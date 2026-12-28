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

    const getPositiveNumber = (value) => {
      if (
        value === null ||
        value === undefined ||
        value === ""
      ) {
        return null;
      }

      const number = Number(value);

      return Number.isFinite(number) && number > 0
        ? number
        : null;
    };

    const getNonNegativeNumber = (value) => {
      if (
        value === null ||
        value === undefined ||
        value === ""
      ) {
        return null;
      }

      const number = Number(value);

      return Number.isFinite(number) && number >= 0
        ? number
        : null;
    };

    const getTimestamp = (value) => {
      if (!value) return null;

      const numericValue = Number(value);

      if (
        Number.isFinite(numericValue) &&
        numericValue > 0
      ) {
        return numericValue;
      }

      const timestamp = new Date(value).getTime();

      return Number.isFinite(timestamp) && timestamp > 0
        ? timestamp
        : null;
    };

    // =====================================================
    // 3. COMMON TIMING CALCULATION
    // =====================================================

    const calculateSessionTiming = (
      startTime,
      allocatedSeconds = null
    ) => {
      const elapsedSeconds = Math.max(
        0,
        Math.floor((Date.now() - startTime) / 1000)
      );

      // Allocated duration unavailable
      if (
        allocatedSeconds === null ||
        !Number.isFinite(allocatedSeconds) ||
        allocatedSeconds < 0
      ) {
        return {
          startTime,
          endTime: null,

          totalSeconds: null,
          elapsedSeconds,

          remainingSeconds: null,
          remainingMinutes: null,

          timingAvailable: false,
          isExpired: false,
        };
      }

      const totalSeconds = Math.floor(
        allocatedSeconds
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

        timingAvailable: true,

        isExpired: remainingSeconds <= 0,
      };
    };

    // =====================================================
    // 4. COMMON INTAKE SELECT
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
    // 5. CHECK ACTIVE CHAT
    // =====================================================

    const currentChatKey =
      `current_chat:${astrologerId}`;

    const roomId = await redis.get(
      currentChatKey
    );

    console.log(
      "[getActiveChatByAstrologerId] Current chat:",
      roomId
    );

    if (roomId) {
      const activeChatKey =
        `active_chat:${roomId}`;

      const activeChatRaw = await redis.get(
        activeChatKey
      );

      if (activeChatRaw) {
        const chatData = JSON.parse(
          activeChatRaw
        );

        // -------------------------------------------------
        // Validate active chat
        // -------------------------------------------------

        if (
          chatData.astrologerId !== astrologerId ||
          !chatData.sessionId ||
          !chatData.userId
        ) {
          throw new Error(
            "Invalid active chat data"
          );
        }

        const {
          sessionId,
          userId,
          appliedOffer,
        } = chatData;

        // -------------------------------------------------
        // Validate start time
        // -------------------------------------------------

        const startTime = getTimestamp(
          chatData.startTime
        );

        if (startTime === null) {
          throw new Error(
            "Invalid chat start time"
          );
        }

        // -------------------------------------------------
        // Validate chat duration
        // -------------------------------------------------

        const chatTime = getPositiveNumber(
          chatData.chatTime
        );

        if (
          chatTime === null ||
          Math.floor(chatTime * 60) <= 0
        ) {
          throw new Error(
            "Invalid chat duration"
          );
        }

        // -------------------------------------------------
        // Validate chat pricing
        // -------------------------------------------------

        const ratePerMin =
          getNonNegativeNumber(
            chatData.ratePerMin
          );

        if (ratePerMin === null) {
          throw new Error(
            "Invalid chat pricing"
          );
        }

        // -------------------------------------------------
        // Fetch chat intake
        // -------------------------------------------------

        const intake =
          await prisma.intake.findFirst({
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
        // Calculate remaining chat duration
        // -------------------------------------------------

        const totalSeconds = Math.floor(
          chatTime * 60
        );

        const timing =
          calculateSessionTiming(
            startTime,
            totalSeconds
          );

        console.log(
          "[getActiveChatByAstrologerId] Chat timing:",
          timing
        );

        // -------------------------------------------------
        // Return active CHAT response
        // -------------------------------------------------

        return {
          success: true,

          message:
            "Active chat fetched successfully",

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

            dob: formatDob(
              intake?.birthDate
            ),

            birthTime:
              intake?.birthTime ?? null,

            gender:
              intake?.gender ?? null,

            occupation:
              intake?.occupation ?? null,

            birthPlace:
              intake?.birthPlace ?? null,

            // Birth coordinates
            latitude:
              intake?.latitude ?? null,

            longitude:
              intake?.longitude ?? null,

            // Pricing
            appliedOffer:
              appliedOffer ??
              intake?.appliedOffer ??
              null,

            ratePerMin,

            // Duration
            chatTime,
            callTime: null,

            durationSource: "REDIS",

            // Timing
            ...timing,
          },
        };
      }
    }

    // =====================================================
    // 6. CHECK ACTIVE CALL
    // =====================================================

    const currentCallKey =
      `current_call:${astrologerId}`;

    const callId = await redis.get(
      currentCallKey
    );

    console.log(
      "[getActiveChatByAstrologerId] Current call:",
      callId
    );

    if (callId) {
      const activeCallKey =
        `active_call:${callId}`;

      const activeCallRaw = await redis.get(
        activeCallKey
      );

      if (activeCallRaw) {
        const callData = JSON.parse(
          activeCallRaw
        );

        // -------------------------------------------------
        // Validate active call
        // -------------------------------------------------

        if (!callData.sessionId) {
          throw new Error(
            "Invalid active call data: sessionId missing"
          );
        }

        if (
          callData.astrologerId &&
          callData.astrologerId !== astrologerId
        ) {
          throw new Error(
            "Invalid active call astrologer"
          );
        }

        // -------------------------------------------------
        // Fetch ongoing CALL session
        // -------------------------------------------------

        const session =
          await prisma.session.findFirst({
            where: {
              id: callData.sessionId,
              astrologerId,
              type: "CALL",
              status: "ONGOING",
              endedAt: null,
            },

            select: {
              id: true,
              userId: true,
              astrologerId: true,
              type: true,
              status: true,
              roomId: true,

              ratePerMin: true,
              durationSec: true,

              startedAt: true,
              endedAt: true,

              coinsDeducted: true,
              coinsEarned: true,

              user: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          });

        if (!session) {
          return {
            success: true,
            message: "No ongoing call session found",
            data: null,
          };
        }

        // -------------------------------------------------
        // Validate ownership
        // -------------------------------------------------

        if (
          callData.userId &&
          callData.userId !== session.userId
        ) {
          throw new Error(
            "Active call user mismatch"
          );
        }

        if (
          session.roomId &&
          session.roomId !== callId
        ) {
          throw new Error(
            "Active call room mismatch"
          );
        }

        // -------------------------------------------------
        // Fetch call intake details
        // -------------------------------------------------

        const intake =
          await prisma.intake.findFirst({
            where: {
              chatId: session.roomId ?? callId,
              userId: session.userId,
              astrologerId,
            },

            select: intakeSelect,

            orderBy: {
              createdAt: "desc",
            },
          });

        // -------------------------------------------------
        // Calculate call start time
        // -------------------------------------------------

        const startTime =
          getTimestamp(callData.startTime) ??
          getTimestamp(session.startedAt) ??
          getTimestamp(callData.loginAt);

        if (startTime === null) {
          throw new Error(
            "Invalid call start time"
          );
        }

        // -------------------------------------------------
        // Calculate call rate per minute
        // -------------------------------------------------

        const ratePerMin =
          getNonNegativeNumber(
            callData.ratePerMin
          ) ??
          getNonNegativeNumber(
            session.ratePerMin
          ) ??
          getNonNegativeNumber(
            intake?.pricePerMin
          );

        if (ratePerMin === null) {
          throw new Error(
            "Invalid call pricing"
          );
        }

        const appliedOffer =
          callData.appliedOffer ??
          intake?.appliedOffer ??
          null;

        // =================================================
        // 7. CALCULATE ALLOCATED CALL DURATION
        // =================================================

        let allocatedSeconds = null;
        let durationSource = "UNAVAILABLE";

        // -------------------------------------------------
        // PRIORITY 1:
        // Total allocated seconds from Redis
        // -------------------------------------------------

        const redisTotalSeconds =
          getNonNegativeNumber(
            callData.totalSeconds
          );

        // -------------------------------------------------
        // PRIORITY 2:
        // Allocated call minutes from Redis
        // -------------------------------------------------

        const redisCallTime =
          getNonNegativeNumber(
            callData.callTime
          );

        if (redisTotalSeconds !== null) {
          allocatedSeconds =
            Math.floor(redisTotalSeconds);

          durationSource = "REDIS";
        }

        else if (redisCallTime !== null) {
          allocatedSeconds =
            Math.floor(redisCallTime * 60);

          durationSource = "REDIS";
        }

        // -------------------------------------------------
        // PRIORITY 3:
        // Wallet-based duration estimate
        //
        // Applicable to NORMAL paid calls where billing
        // has not already deducted the call charges.
        // -------------------------------------------------

        else if (
          ratePerMin > 0 &&
          appliedOffer === "NORMAL" &&
          Number(session.coinsDeducted) === 0
        ) {
          const [wallet, existingDebit] =
            await Promise.all([
              prisma.userWallet.findFirst({
                where: {
                  userId: session.userId,
                },

                select: {
                  id: true,
                  balanceCoins: true,
                  lockedCoins: true,
                },
              }),

              prisma.walletTransaction.findFirst({
                where: {
                  sessionId: session.id,
                  type: "DEBIT",
                },

                select: {
                  id: true,
                },
              }),
            ]);

          if (wallet) {
            const balanceCoins =
              getNonNegativeNumber(
                wallet.balanceCoins
              );

            const lockedCoins =
              getNonNegativeNumber(
                wallet.lockedCoins
              );

            // Avoid double-counting deducted or locked coins
            if (
              balanceCoins !== null &&
              lockedCoins === 0 &&
              !existingDebit
            ) {
              const availableCoins = Math.max(
                0,
                balanceCoins - lockedCoins
              );

              // Assumes proportional per-second billing
              allocatedSeconds = Math.floor(
                (availableCoins / ratePerMin) * 60
              );

              durationSource =
                "WALLET_ESTIMATE";

              console.log(
                "[ACTIVE CALL WALLET CALCULATION]",
                {
                  sessionId: session.id,
                  balanceCoins,
                  lockedCoins,
                  availableCoins,
                  ratePerMin,
                  allocatedSeconds,
                  allocatedMinutes:
                    allocatedSeconds / 60,
                }
              );
            }
          }
        }

        // =================================================
        // 8. CALCULATE REMAINING CALL TIME
        // =================================================

        const timing =
          calculateSessionTiming(
            startTime,
            allocatedSeconds
          );

        console.log(
          "[getActiveChatByAstrologerId] Call timing:",
          {
            sessionId: session.id,
            callId,

            databaseDurationSec:
              session.durationSec,

            coinsDeducted:
              session.coinsDeducted,

            ratePerMin,

            durationSource,

            ...timing,
          }
        );

        // =================================================
        // 9. RETURN ACTIVE CALL RESPONSE
        // =================================================

        return {
          success: true,

          message:
            "Active call fetched successfully",

          data: {
            type: "CALL",

            roomId:
              session.roomId ?? callId,

            callId,

            sessionId: session.id,

            userId: session.userId,

            astrologerId:
              session.astrologerId,

            intakeId:
              intake?.id ?? null,

            // User birth details
            userName:
              intake?.name ??
              session.user?.name ??
              null,

            dob: formatDob(
              intake?.birthDate
            ),

            birthTime:
              intake?.birthTime ?? null,

            gender:
              intake?.gender ?? null,

            occupation:
              intake?.occupation ?? null,

            birthPlace:
              intake?.birthPlace ?? null,

            // Birth coordinates
            latitude:
              intake?.latitude ?? null,

            longitude:
              intake?.longitude ?? null,

            // Pricing and offers
            appliedOffer,

            ratePerMin,

            // Duration
            chatTime: null,

            callTime:
              timing.totalSeconds !== null
                ? timing.totalSeconds / 60
                : null,

            durationSource,

            // Timing
            ...timing,
          },
        };
      }
    }

    // =====================================================
    // 10. NO ACTIVE SESSION
    // =====================================================

    return {
      success: true,

      message:
        "No active chat or call found",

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

