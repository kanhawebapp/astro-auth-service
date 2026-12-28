import prisma from "../config/prisma.js";
import redis from "../config/redis.js";
import { generateOtp } from "../utils/otp.js";
import {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  verifyAccessToken,
} from "../config/jwt.js";
import crypto from "crypto";
import { sendOTP } from "./smsService.js";

const OTP_EXPIRE = 300;
const OTP_RATE_LIMIT = 20;
const OTP_RATE_WINDOW = 600;
const LOGIN_FAIL_LIMIT = 5;
const LOGIN_FAIL_WINDOW = 900;

const REFRESH_COOKIE_NAME = "refreshToken";
const ACCESS_COOKIE_NAME = "accessToken";
const REFRESH_EXPIRE_DAYS = 7;

// ================= REGISTER =================
export const registerAstrologerService = async (data) => {
  const exists = await prisma.astrologer.findFirst({
    where: { OR: [{ email: data.email }, { contactNo: data.contactNo }] },
  });

  if (exists) throw new Error("Astrologer already registered");

  // Fixed: Added optional chaining and null check
  if (!data.profilePic || !data.profilePic.match(/\.(jpg|jpeg|png)$/i)) {
    throw new Error("Invalid profile picture format");
  }

  return prisma.astrologer.create({
    data: {
      ...data,
      dateOfBirth: new Date(data.dateOfBirth),
      addresses: { create: data.addresses },
      experiences: { create: data.experiences },
    },
    include: { addresses: true, experiences: true },
  });
};

// ================= REQUEST OTP =================
export const requestOtpService = async (contactNo) => {
  const astrologer = await prisma.astrologer.findFirst({
    where: { contactNo },
  });

  if (!astrologer) throw new Error("Astrologer not found");
  // if (astrologer.approvalStatus !== "APPROVED")
  //   throw new Error("Astrologer not approved");

  const rateKey = `otp_rate:${contactNo}`;
  const count = await redis.incr(rateKey);

  if (count === 1) await redis.expire(rateKey, OTP_RATE_WINDOW);
  if (count > OTP_RATE_LIMIT)
    throw new Error("Too many OTP requests. Try later.");

  const otp = generateOtp();
  //const otp=1234;
  const countryCode="+91";
  const mobile=contactNo.trim();
  await redis.set(`astrologer_otp:${contactNo}`, otp, "EX", OTP_EXPIRE);
   await sendOTP({
  countryCode,
  mobile,
  otp,
});


  return {
    message: "OTP sent successfully",
  };
};

// ================= VERIFY OTP =================
export const verifyOtpService = async (contactNo, otp, res) => {
  const storedOtp = await redis.get(`astrologer_otp:${contactNo}`);

  if (!storedOtp || storedOtp !== otp) {
    const failKey = `login_fail:${contactNo}`;
    const fails = await redis.incr(failKey);

    if (fails === 1) await redis.expire(failKey, LOGIN_FAIL_WINDOW);
    if (fails > LOGIN_FAIL_LIMIT) throw new Error("Too many failed attempts.");

    throw new Error("Invalid OTP");
  }

  await redis.del(`astrologer_otp:${contactNo}`);
  await redis.del(`login_fail:${contactNo}`);

  const astrologer = await prisma.astrologer.findFirst({
    where: { contactNo },
  });

  if (!astrologer) {
    throw new Error("Astrologer not found");
  }

  const sessionId = crypto.randomUUID();

  // Logout previous device automatically
  const oldSession = await redis.get(`astro:session:${astrologer.id}`);
  if (oldSession) {
    // Optional: Emit force_logout through socket if connected
    await redis.del(`astro:session:${astrologer.id}`);
    await redis.del(`refresh:${astrologer.id}`);
  }

  const payload = { id: astrologer.id, role: "ASTROLOGER", sessionId };

  const accessToken = generateAccessToken(payload);
  const refreshToken = generateRefreshToken(payload);

  await prisma.astrologer.update({
    where: { id: astrologer.id },
    data: {
      refreshToken,
      isOnline: true,
    },
  });

  // await redis.set(
  //   `presence:astro:${astrologer.id}`,
  //   JSON.stringify({
  //     online: true,
  //     socketId: null,
  //     appState: "foreground",
  //     playerId: null,
  //     lastSeen: Date.now(),
  //     Source: "web",
  //   }),
  // );

  await redis.set(
    `astro:session:${astrologer.id}`,
    JSON.stringify({
      sessionId,
      loginAt: Date.now(),
    }),
    "EX",
    REFRESH_EXPIRE_DAYS * 24 * 60 * 60,
  );

  // Safe cookie set (important for tests)
  if (res) {
    res.cookie(ACCESS_COOKIE_NAME, accessToken, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      domain: `.${process.env.DOMAIN_NAME}`,
      path: "/",
      maxAge: 24 * 60 * 60 * 1000,
    });

    res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      domain: `.${process.env.DOMAIN_NAME}`,
      path: "/",
      maxAge: REFRESH_EXPIRE_DAYS * 24 * 60 * 60 * 1000,
    });
  }

  return { accessToken,refreshToken, astrologer };
};

// ================= REFRESH =================
export const refreshTokenService = async (req, res) => {
  if (!req || !req.cookies) throw new Error("Request context missing");

  const token = req.cookies[REFRESH_COOKIE_NAME];

  if (!token) throw new Error("Refresh token missing");

  let decoded;
  try {
    decoded = verifyRefreshToken(token);
  } catch (error) {
    throw new Error("Invalid refresh token");
  }

  // Check session exists
  const session = await redis.get(`astro:session:${decoded.id}`);
  if (!session) {
    throw new Error("Session expired");
  }

  const { sessionId } = JSON.parse(session);
  if (sessionId !== decoded.sessionId) {
    throw new Error("Logged in from another device");
  }

  const astrologer = await prisma.astrologer.findUnique({
    where: { id: decoded.id },
  });

  if (!astrologer) throw new Error("Astrologer not found");
  if (astrologer.refreshToken !== token)
    throw new Error("Refresh token mismatch");

  const newAccessToken = generateAccessToken({
    id: astrologer.id,
    role: "ASTROLOGER",
    sessionId,
  });

  const newRefreshToken = generateRefreshToken({
    id: astrologer.id,
    role: "ASTROLOGER",
    sessionId,
  });

  await prisma.astrologer.update({
    where: { id: astrologer.id },
    data: { refreshToken: newRefreshToken },
  });

  await redis.set(
    `refresh:${astrologer.id}`,
    newRefreshToken,
    "EX",
    REFRESH_EXPIRE_DAYS * 24 * 60 * 60,
  );
  if (res) {
    res.cookie(ACCESS_COOKIE_NAME, newAccessToken, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      domain:`.${process.env.DOMAIN_NAME}`,
      path: "/",
      maxAge: 24 * 60 * 60 * 1000,
    });

    res.cookie(REFRESH_COOKIE_NAME, newRefreshToken, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      domain: `.${process.env.DOMAIN_NAME}`,
      path: "/",
      maxAge: REFRESH_EXPIRE_DAYS * 24 * 60 * 60 * 1000,
    });
  }

  return { accessToken: newAccessToken };
};

// ================= LOGOUT =================
export const logoutService = async (req, res) => {
  if (!req?.cookies) {
    throw new Error("Request context missing");
  }

  const token = req.cookies[REFRESH_COOKIE_NAME];

  if (!token) {
    throw new Error("Access token missing");
  }

  let decoded;
  try {
    decoded = verifyRefreshToken(token);
  } catch (error) {
    throw new Error("Invalid access token");
  }

  // Delete all session data
  await Promise.all([
    redis.del(`astro:session:${decoded.id}`),
    redis.del(`refresh:${decoded.id}`),
    redis.del(`presence:astro:${decoded.id}`),
  ]);

  await prisma.astrologer.update({
    where: {
      id: decoded.id,
    },
    data: {
      refreshToken: null,
      isOnline: false,
    },
  });

  if (res) {
    res.clearCookie(ACCESS_COOKIE_NAME, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      domain: `.${process.env.DOMAIN_NAME}`,
      path: "/",
    });

    res.clearCookie(REFRESH_COOKIE_NAME, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      domain: `.${process.env.DOMAIN_NAME}`,
      path: "/",
    });
  }

  return "Logged out successfully";
};

// =====================================================
// GET ACTIVE CHAT BY ASTROLOGER ID
// =====================================================




export const getActiveChatByAstrologerIdService = async (
  astrologerId
) => {
  try {
    // =====================================================
    // 1. VALIDATE ASTROLOGER ID
    // =====================================================

    if (!astrologerId) {
      throw new Error("Astrologer ID is required");
    }

    // =====================================================
    // 2. HELPER FUNCTIONS
    // =====================================================

    const formatDob = (dob) => {
      if (!dob) return null;

      const date = new Date(dob);

      if (Number.isNaN(date.getTime())) {
        return null;
      }

      return date.toISOString().split("T")[0];
    };

    const calculateSessionTiming = (
      startTime,
      totalSeconds
    ) => {
      const elapsedSeconds = Math.max(
        0,
        Math.floor((Date.now() - startTime) / 1000)
      );

      const remainingSeconds = Math.max(
        0,
        totalSeconds - elapsedSeconds
      );

      const remainingMinutes = Math.ceil(
        remainingSeconds / 60
      );

      const endTime =
        startTime + totalSeconds * 1000;

      return {
        startTime,
        endTime,
        totalSeconds,
        elapsedSeconds,
        remainingSeconds,
        remainingMinutes,
        isExpired: remainingSeconds <= 0,
      };
    };

    // =====================================================
    // 3. COMMON INTAKE SELECT
    // =====================================================

    const intakeSelect = {
      id: true,
      name: true,
      occupation: true,
      gender: true,
      birthDate: true,
      birthTime: true,
      birthPlace: true,
      latitude: true,
      longitude: true,
      appliedOffer: true,
      pricePerMin: true,
    };

    // =====================================================
    // 4. CHECK ACTIVE CHAT
    // =====================================================

    const currentChatKey =
      `current_chat:${astrologerId}`;

    const roomId = await redis.get(currentChatKey);

    console.log(
      "[getActiveChatByAstrologerId] Current chat:",
      roomId
    );

    if (roomId) {
      const activeChatKey = `active_chat:${roomId}`;

      const activeChatRaw = await redis.get(
        activeChatKey
      );

      if (activeChatRaw) {
        const chatData = JSON.parse(activeChatRaw);

        console.log(
          "[getActiveChatByAstrologerId] Active chat:",
          chatData
        );

        // -------------------------------------------------
        // Validate active chat data
        // -------------------------------------------------

        if (
          chatData.astrologerId !== astrologerId ||
          !chatData.sessionId ||
          !chatData.userId
        ) {
          throw new Error("Invalid active chat data");
        }

        const {
          sessionId,
          userId,
          startTime,
          chatTime,
          ratePerMin,
          appliedOffer,
        } = chatData;

        const numericStartTime = Number(startTime);
        const numericChatTime = Number(chatTime);
        const numericRatePerMin = Number(ratePerMin);

        // -------------------------------------------------
        // Validate timing and pricing
        // -------------------------------------------------

        if (
          startTime == null ||
          !Number.isFinite(numericStartTime) ||
          numericStartTime <= 0 ||
          chatTime == null ||
          !Number.isFinite(numericChatTime) ||
          numericChatTime <= 0 ||
          ratePerMin == null ||
          !Number.isFinite(numericRatePerMin) ||
          numericRatePerMin < 0
        ) {
          throw new Error(
            "Invalid chat timing or pricing data"
          );
        }

        // -------------------------------------------------
        // Fetch intake details
        // -------------------------------------------------

        const intake = await prisma.intake.findFirst({
          where: {
            chatId: roomId,
            userId,
            astrologerId,
          },
          select: intakeSelect,
          orderBy: {
            createdAt: "desc",
          },
        });

        // -------------------------------------------------
        // Calculate remaining chat time
        // -------------------------------------------------

        const totalSeconds = Math.floor(
          numericChatTime * 60
        );

        const timing = calculateSessionTiming(
          numericStartTime,
          totalSeconds
        );

        // -------------------------------------------------
        // Return active chat response
        // -------------------------------------------------

        return {
          success: true,
          message: "Active chat fetched successfully",

          data: {
            type: "CHAT",

            roomId,
            callId: null,

            sessionId,
            userId,
            astrologerId,

            intakeId: intake?.id ?? null,

            // User birth details
            userName: intake?.name ?? null,
            dob: formatDob(intake?.birthDate),
            birthTime: intake?.birthTime ?? null,
            gender: intake?.gender ?? null,
            occupation: intake?.occupation ?? null,
            birthPlace: intake?.birthPlace ?? null,

            // Birth location
            latitude: intake?.latitude ?? null,
            longitude: intake?.longitude ?? null,

            // Pricing
            appliedOffer:
              appliedOffer ??
              intake?.appliedOffer ??
              null,

            ratePerMin: numericRatePerMin,

            // Duration
            chatTime: numericChatTime,
            callTime: null,

            // Timing details
            ...timing,
          },
        };
      }
    }

    // =====================================================
    // 5. CHECK ACTIVE CALL
    // =====================================================

    const currentCallKey =
      `current_call:${astrologerId}`;

    const callId = await redis.get(currentCallKey);

    console.log(
      "[getActiveChatByAstrologerId] Current call:",
      callId
    );

    if (callId) {
      const activeCallKey = `active_call:${callId}`;

      const activeCallRaw = await redis.get(
        activeCallKey
      );

      if (activeCallRaw) {
        const callData = JSON.parse(activeCallRaw);

        console.log(
          "[getActiveChatByAstrologerId] Active call:",
          callData
        );

        // -------------------------------------------------
        // Validate active call data
        // -------------------------------------------------

        if (!callData.sessionId) {
          throw new Error(
            "Invalid active call data: sessionId missing"
          );
        }

        // -------------------------------------------------
        // Fetch session details
        // -------------------------------------------------

        const session = await prisma.session.findFirst({
          where: {
            id: callData.sessionId,
            astrologerId,
            type: "CALL",
          },

          select: {
            id: true,
            userId: true,
            astrologerId: true,
            type: true,
            status: true,
            ratePerMin: true,
            durationSec: true,
            startedAt: true,
            endedAt: true,
            roomId: true,

            // Only valid User model fields
            user: {
              select: {
                id: true,
                name: true,
                birthDate: true,
                mobile: true,
              },
            },
          },
        });

        if (!session) {
          throw new Error(
            "Active call session not found"
          );
        }

        // -------------------------------------------------
        // Check whether session has already ended
        // -------------------------------------------------

        if (session.endedAt) {
          return {
            success: true,
            message: "Call session has already ended",
            data: null,
          };
        }

        // -------------------------------------------------
        // Fetch call intake details
        // -------------------------------------------------

        const possibleIntakeIds = [
          callId,
          session.roomId,
          session.id,
        ].filter(Boolean);

        const intake = await prisma.intake.findFirst({
          where: {
            userId: session.userId,
            astrologerId,

            chatId: {
              in: [...new Set(possibleIntakeIds)],
            },
          },

          select: intakeSelect,

          orderBy: {
            createdAt: "desc",
          },
        });

        console.log(
          "[getActiveChatByAstrologerId] Call intake found:",
          intake?.id ?? null
        );

        // -------------------------------------------------
        // Calculate call start time
        // -------------------------------------------------

        const startTime = session.startedAt
          ? new Date(session.startedAt).getTime()
          : Number(callData.loginAt);

        if (
          !Number.isFinite(startTime) ||
          startTime <= 0
        ) {
          throw new Error("Invalid call start time");
        }

        // -------------------------------------------------
        // Calculate total call duration
        // -------------------------------------------------

        const totalSeconds = Math.floor(
          Number(session.durationSec)
        );

        if (
          !Number.isFinite(totalSeconds) ||
          totalSeconds <= 0
        ) {
          throw new Error("Invalid call duration");
        }

        // -------------------------------------------------
        // Validate call pricing
        // -------------------------------------------------

        const numericRatePerMin = Number(
          session.ratePerMin ?? 0
        );

        if (
          !Number.isFinite(numericRatePerMin) ||
          numericRatePerMin < 0
        ) {
          throw new Error("Invalid call pricing");
        }

        // -------------------------------------------------
        // Calculate remaining call time
        // -------------------------------------------------

        const timing = calculateSessionTiming(
          startTime,
          totalSeconds
        );

        // -------------------------------------------------
        // Return active call response
        // -------------------------------------------------

        return {
          success: true,
          message: "Active call fetched successfully",

          data: {
            type: "CALL",

            roomId: session.roomId ?? null,
            callId,

            sessionId: session.id,
            userId: session.userId,
            astrologerId: session.astrologerId,

            intakeId: intake?.id ?? null,

            // User details from Intake
            userName:
              intake?.name ??
              session.user?.name ??
              null,

            dob: formatDob(intake?.birthDate),

            birthTime: intake?.birthTime ?? null,
            gender: intake?.gender ?? null,
            occupation: intake?.occupation ?? null,
            birthPlace: intake?.birthPlace ?? null,

            // Birth location
            latitude: intake?.latitude ?? null,
            longitude: intake?.longitude ?? null,

            // Pricing
            appliedOffer: intake?.appliedOffer ?? null,

            ratePerMin: numericRatePerMin,

            // Duration
            chatTime: null,
            callTime: totalSeconds / 60,

            // Timing details
            ...timing,
          },
        };
      }
    }

    // =====================================================
    // 6. NO ACTIVE CHAT OR CALL
    // =====================================================

    return {
      success: true,
      message: "No active chat or call found",
      data: null,
    };
  } catch (error) {
    console.error(
      "getActiveChatByAstrologerIdService error:",
      error
    );

    throw error;
  }
};


