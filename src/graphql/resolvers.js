import prisma from "../config/prisma.js";
import { generateKundali } from "../services/astrologyServices.js";
import {
  logoutService,
  refreshTokenService,
  verifyOtpService,
  requestOtpService,
  getActiveChatByAstrologerIdService
} from "../services/auth.service.js";

import { getChatMessages } from "../services/messageService.js";

import { generateRtcToken } from "../utils/agoraToken.js";
import { GraphQLError } from "graphql";
//const GraphQLJSON = require("graphql-type-json");
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import GraphQLUpload from "graphql-upload/GraphQLUpload.mjs";

import {
  createAgoraChatRoom,
  generateAgoraChatUserToken,
  registerAgoraChatUser,
} from "../services/agoraChatService.js";
import { sendScheduledLiveNotification,sendLiveStartedNotification } from "../services/sendLiveNotification.js";

export default {
  //JSON: GraphQLJSON,
  Upload: GraphQLUpload,
  Query: {
    getAstrologerEarnings: async (_, __, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }
        const astrologerId = user.id;
        const wallet = await prisma.astrologerWallet.findUnique({
          where: {
            astrologerId,
          },
          include: {
            transactions: {
              orderBy: {
                createdAt: "desc",
              },
              take: 20,
              select: {
                id: true,
                type: true,
                amount: true,
                coins: true,
                description: true,
                createdAt: true,
                sessionId: true,
              },
            },
          },
        });

        if (!wallet) {
          return {
            summary: {
              totalEarnings: 0,
              totalWithdrawn: 0,
              currentBalance: 0,
              totalSessions: 0,
              totalChatMinutes: 0,
            },

            transactions: [],
          };
        }

        const sessions = await prisma.session.findMany({
          where: {
            astrologerId,
            status: "COMPLETED",
          },

          select: {
            durationSec: true,
          },
        });

        const totalSessions = sessions.length;

        let totalChatMinutes = 0;

        sessions.forEach((s) => {
          totalChatMinutes += Math.ceil((s.durationSec || 0) / 60);
        });

        return {
          summary: {
            totalEarnings: wallet.totalEarned || 0,

            totalWithdrawn: wallet.totalWithdrawn || 0,

            currentBalance: wallet.balanceCoins || 0,

            totalSessions,

            totalChatMinutes,
          },

          transactions: wallet.transactions.map((t) => ({
            id: t.id,

            type: t.type,

            amount: t.amount || 0,

            coins: t.coins || 0,

            description: t.description || "",
            sessionId: t.sessionId,
            createdAt: t.createdAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("getAstrologerEarnings error:", error);

        throw new Error(error.message || "Failed to fetch earnings");
      }
    },
    getAstrologerPayoutSummary: async (_, __, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        const [astrologer, payoutSummary] = await Promise.all([
          prisma.astrologer.findUnique({
            where: {
              id: astrologerId,
            },
            select: {
              id: true,
              name: true,
              displayName: true,
              profilePic: true,
              rating: true,
              experience: true,
            },
          }),

          prisma.astrologerPayout.aggregate({
            where: {
              astrologerId,
            },

            _sum: {
              totalRevenue: true,
              commission: true,
              earning: true,
              pgCharge: true,
              pgTotal: true,
              grossAmount: true,
              tdsAmount: true,
              payableAmount: true,
              lastPaidAmount: true,
              igst: true,
              cgst: true,
              sgst: true,
            },

            _avg: {
              commissionPercent: true,
              pgChargeRate: true,
              gstRate: true,
              tdsPercent: true,
            },

            _count: {
              id: true,
            },
          }),
        ]);

        return {
          success: true,
          message: "Payout summary fetched successfully",

          astrologer,

          summary: {
            totalPayouts: payoutSummary._count.id,

            totalRevenue: payoutSummary._sum.totalRevenue || 0,
            totalCommission: payoutSummary._sum.commission || 0,
            totalEarning: payoutSummary._sum.earning || 0,

            totalPgCharge: payoutSummary._sum.pgCharge || 0,
            totalPgTotal: payoutSummary._sum.pgTotal || 0,

            totalGrossAmount: payoutSummary._sum.grossAmount || 0,

            totalTdsAmount: payoutSummary._sum.tdsAmount || 0,

            totalLastPaidAmount: payoutSummary._sum.lastPaidAmount || 0,

            totalPayableAmount: payoutSummary._sum.payableAmount || 0,

            totalIGST: payoutSummary._sum.igst || 0,
            totalCGST: payoutSummary._sum.cgst || 0,
            totalSGST: payoutSummary._sum.sgst || 0,

            averageCommissionPercent: payoutSummary._avg.commissionPercent || 0,

            averagePgChargeRate: payoutSummary._avg.pgChargeRate || 0,

            averageGstRate: payoutSummary._avg.gstRate || 0,

            averageTdsPercent: payoutSummary._avg.tdsPercent || 0,
          },
        };
      } catch (error) {
        console.error("getAstrologerPayoutSummary:", error);
        throw new Error(error.message || "Failed to fetch payout summary");
      }
    },

    getAstrologerChatHistory: async (_, { filter = {} }, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        const {
          page = 1,
          limit = 10,
          userName,
          status,
          startDate,
          endDate,
          source,
        } = filter;

        const skip = (page - 1) * limit;

        const where = {
          astrologerId,
          type: "CHAT",
          ...(status && {
            status,
          }),

          ...(source && {
            source,
          }),

          ...(startDate || endDate
            ? {
                createdAt: {
                  ...(startDate && {
                    gte: new Date(startDate),
                  }),
                  ...(endDate && {
                    lte: new Date(endDate),
                  }),
                },
              }
            : {}),
        };

        /* =====================================
       TOTAL COUNT
    ===================================== */

        const totalCount = await prisma.session.count({
          where,
        });

        /* =====================================
       FETCH SESSIONS
    ===================================== */

        const sessions = await prisma.session.findMany({
          where,

          include: {
            user: {
              select: {
                id: true,
                name: true,
                mobile: true,
                countryCode: true,
              },
            },

            review: {
              select: {
                rating: true,
                comment: true,
              },
            },

            // Messages are optional; roomId comes directly from Session.
            messages: {
              orderBy: {
                createdAt: "desc",
              },
              take: 1,
              select: {
                roomId: true,
                message: true,
              },
            },
          },

          orderBy: {
            createdAt: "desc",
          },

          skip,
          take: limit,
        });

        /* =====================================
       GET ROOM IDS FROM SESSION
    ===================================== */

        const roomIds = [
          ...new Set(sessions.map((session) => session.roomId).filter(Boolean)),
        ];

        /* =====================================
       FETCH MATCHING INTAKES
    ===================================== */

        let intakeMap = new Map();

        if (roomIds.length > 0) {
          const intakes = await prisma.intake.findMany({
            where: {
              chatId: {
                in: roomIds,
              },
            },

            select: {
              chatId: true,
              name: true,
              birthPlace: true,
              birthDate: true,
              birthTime: true,
              occupation: true,
              gender: true,
              createdAt: true,
              source: true,
            },
          });

          console.log("intakes--------------------data------:", intakes);

          intakeMap = new Map(intakes.map((intake) => [intake.chatId, intake]));
        }

        /* =====================================
       OPTIONAL SEARCH BY INTAKE NAME
    ===================================== */

        let filteredSessions = sessions;

        if (userName) {
          filteredSessions = sessions.filter((session) => {
            const roomId = session.roomId;
            const intake = intakeMap.get(roomId);

            return intake?.name?.toLowerCase().includes(userName.toLowerCase());
          });
        }

        /* =====================================
       RESPONSE DATA
    ===================================== */

        const data = filteredSessions.map((session) => {
          const lastMessage = session.messages?.[0] || null;

          // Always get roomId from Session, not Message.
          const roomId = session.roomId;

          const intake = intakeMap.get(roomId);

          const durationMinutes = session.durationSec ? session.durationSec : 0;

          return {
            sessionId: session.id,
            userId: session.user?.id || null,
            roomId,

            // Intake name, falling back to the registered user's name.
            userName: intake?.name || session.user?.name || "",

            userMobile: session.user?.mobile || "",

            userCountryCode: session.user?.countryCode || "",

            birthPlace: intake?.birthPlace || "",

            birthDate: intake?.birthDate
              ? intake.birthDate.toISOString()
              : null,

            birthTime: intake?.birthTime || "",

            occupation: intake?.occupation || "",

            gender: intake?.gender || null,

            intakeName: intake?.name || "",

            startedAt: session.startedAt
              ? session.startedAt.toISOString()
              : null,

            endedAt: session.endedAt ? session.endedAt.toISOString() : null,

            createdAt: session.createdAt
              ? session.createdAt.toISOString()
              : null,

            status: session.status,

            durationSec: session.durationSec || 0,

            durationMinutes,

            ratePerMin: session.ratePerMin || 0,

            coinsEarned: session.coinsEarned || 0,

            commission: session.commission || 0,

            rating: session.review?.rating ?? null,

            reviewComment: session.review?.comment ?? null,

            lastMessage: lastMessage?.message || "",

            source: session.source || null,

            intakeSource: intake?.source || null,
          };
        });

        return {
          success: true,
          totalCount,
          currentPage: page,
          totalPages: Math.ceil(totalCount / limit),
          data,
        };
      } catch (error) {
        console.error("getAstrologerChatHistory error:", error);

        throw new Error(error.message || "Failed to fetch chat history");
      }
    },

    getSessionMessages: async (_, { sessionId }, { user }) => {
      try {
        /* =====================================
       AUTH CHECK
    ===================================== */
        if (!user) {
          throw new Error("Unauthorized");
        }

        /* =====================================
       VALIDATE SESSION
    ===================================== */
        const session = await prisma.session.findUnique({
          where: {
            id: sessionId,
          },

          select: {
            id: true,
            astrologerId: true,
          },
        });

        if (!session) {
          throw new Error("Session not found");
        }

        /* =====================================
       SECURITY CHECK
    ===================================== */
        if (session.astrologerId !== user.id) {
          throw new Error("Access denied");
        }

        /* =====================================
       FETCH MESSAGES
    ===================================== */
        const messages = await prisma.message.findMany({
          where: {
            sessionId,
          },

          orderBy: {
            createdAt: "asc",
          },
        });

        /* =====================================
       RESPONSE
    ===================================== */
        return {
          success: true,

          totalCount: messages.length,

          data: messages.map((msg) => ({
            id: msg.id,

            msgId: msg.msgId,

            roomId: msg.roomId,

            senderId: msg.senderId,

            receiverId: msg.receiverId || null,

            message: msg.message || null,

            image: msg.image || null,

            sender: msg.sender,

            replyTo: msg.replyTo ? JSON.stringify(msg.replyTo) : null,
            time: msg.time,

            createdAt: msg.createdAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("getSessionMessages error:", error);

        throw new Error(error.message || "Failed to fetch messages");
      }
    },

    getAstrologerCallHistory: async (_, { filter = {} }, { user }) => {
      try {
        /* =====================================
       AUTH CHECK
    ===================================== */
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        const {
          page = 1,
          limit = 10,
          userName,
          status,
          startDate,
          endDate,
          source,
        } = filter;

        const skip = (page - 1) * limit;

        /* =====================================
       FILTER
    ===================================== */
        const where = {
          astrologerId,
          type: "CALL",

          ...(status && {
            status,
          }),

          ...(source && {
            source,
          }),

          ...(startDate || endDate
            ? {
                createdAt: {
                  ...(startDate && {
                    gte: new Date(startDate),
                  }),
                  ...(endDate && {
                    lte: new Date(endDate),
                  }),
                },
              }
            : {}),

          ...(userName && {
            user: {
              name: {
                contains: userName,
                mode: "insensitive",
              },
            },
          }),
        };

        /* =====================================
       TOTAL COUNT
    ===================================== */
        const totalCount = await prisma.session.count({
          where,
        });

        /* =====================================
       FETCH SESSIONS
    ===================================== */
        const sessions = await prisma.session.findMany({
          where,
          include: {
            user: {
              select: {
                id: true,
                name: true,
                mobile: true,
                countryCode: true,
              },
            },
            messages: {
              orderBy: {
                createdAt: "desc",
              },
              take: 1,
              select: {
                roomId: true,
                message: true,
              },
            },
          },
          orderBy: {
            createdAt: "desc",
          },
          skip,
          take: limit,
        });

        /* =====================================
       RESPONSE
    ===================================== */
        const data = sessions.map((session) => {
          const lastMessage = session.messages?.[0] || null;

          let durationMinutes = 0;
          if (session.durationSec) {
            durationMinutes = session.durationSec || 0;
          }

          return {
            sessionId: session.id,
            userId: session.user?.id || null,
            roomId: lastMessage?.roomId || null,
            userName: session.user?.name || null,
            userMobile: session.user?.mobile || null,
            userCountryCode: session.user?.countryCode || null,
            startedAt: session.startedAt
              ? session.startedAt.toISOString()
              : null,
            endedAt: session.endedAt ? session.endedAt.toISOString() : null,
            createdAt: session.createdAt
              ? session.createdAt.toISOString()
              : null,
            status: session.status,
            durationSec: session.durationSec || 0,
            durationMinutes,
            ratePerMin: session.ratePerMin || 0,
            coinsEarned: session.coinsEarned || 0,
            commission: session.commission || 0,
            lastMessage: lastMessage?.message || null,
            source: session.source || null,
          };
        });

        return {
          success: true,
          totalCount,
          currentPage: page,
          totalPages: Math.ceil(totalCount / limit),
          data,
        };
      } catch (error) {
        console.error("getAstrologerCallHistory error:", error);
        throw new Error(error.message || "Failed to fetch call history");
      }
    },

    getAstrologerWalletTransactions: async (
      _,
      { page = 1, limit = 20 },
      { user },
    ) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        const skip = (page - 1) * limit;

        const wallet = await prisma.astrologerWallet.findUnique({
          where: {
            astrologerId,
          },
        });

        if (!wallet) {
          return {
            success: true,

            totalCount: 0,

            currentPage: page,

            totalPages: 0,

            data: [],
          };
        }

        const totalCount = await prisma.walletTransaction.count({
          where: {
            astrologerWalletId: wallet.id,
          },
        });

        const transactions = await prisma.walletTransaction.findMany({
          where: {
            astrologerWalletId: wallet.id,
          },

          orderBy: {
            createdAt: "desc",
          },

          skip,

          take: limit,
        });

        return {
          success: true,

          totalCount,

          currentPage: page,

          totalPages: Math.ceil(totalCount / limit),

          data: transactions.map((txn) => ({
            id: txn.id,
            sessionId: txn.sessionId,
            type: txn.type,

            amount: txn.amount || 0,

            coins: txn.coins || 0,

            description: txn.description || "",

            createdAt: txn.createdAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("getAstrologerWalletTransactions error:", error);

        throw new Error(error.message || "Failed to fetch wallet transactions");
      }
    },
    getAstrologerReviews: async (_, { filter = {} }, { user }) => {
      try {
        /* =====================================
       AUTH CHECK
    ===================================== */
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        /* =====================================
       PAGINATION
    ===================================== */
        const page = Number(filter.page) || 1;
        const limit = Number(filter.limit) || 10;

        const skip = (page - 1) * limit;

        /* =====================================
       FILTER
    ===================================== */
        const where = {
          astrologerId,

          ...(filter.rating && {
            rating: Number(filter.rating),
          }),
        };

        /* =====================================
       TOTAL COUNT
    ===================================== */
        const totalCount = await prisma.review.count({
          where,
        });

        /* =====================================
       FETCH REVIEWS
    ===================================== */
        const reviews = await prisma.review.findMany({
          where,

          include: {
            session: {
              select: {
                id: true,
                type: true,
                status: true,
                startedAt: true,
                endedAt: true,
                durationSec: true,
                createdAt: true,
              },
            },
          },

          orderBy: {
            createdAt: "desc",
          },

          skip,
          take: limit,
        });

        /* =====================================
       RESPONSE
    ===================================== */
        return {
          success: true,

          totalCount,

          currentPage: page,

          totalPages: Math.ceil(totalCount / limit),

          limit,

          data: reviews.map((review) => ({
            id: review.id,

            /* Session Details */
            sessionId: review.session?.id || review.sessionId || null,
            sessionType: review.session?.type || null,
            sessionStatus: review.session?.status || null,

            durationSec: review.session?.durationSec || 0,

            startedAt: review.session?.startedAt
              ? review.session.startedAt.toISOString()
              : null,

            endedAt: review.session?.endedAt
              ? review.session.endedAt.toISOString()
              : null,

            /* Review Details */
            userName: review.userName || "",
            astroName: review.astroName || "",

            rating: review.rating,

            comment: review.comment || "",

            reply: review.reply || null,

            isFlagged: review.isFlagged || false,

            createdAt: review.createdAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("getAstrologerReviews error:", error);

        throw new Error(error.message || "Failed to fetch reviews");
      }
    },
    getUserDetails: async (_, { userId }, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const userData = await prisma.user.findUnique({
          where: {
            id: userId,
          },
          include: {
            wallet: true,
            sessions: {
              select: {
                status: true,
              },
            },
            reviews: {
              select: {
                id: true,
              },
            },
          },
        });

        if (!userData) {
          throw new Error("User not found");
        }

        const totalSessions = userData.sessions.length;

        const completedSessions = userData.sessions.filter(
          (session) => session.status === "COMPLETED",
        ).length;

        return {
          id: userData.id,

          name: userData.name,
          mobile: userData.mobile,
          countryCode: userData.countryCode,

          gender: userData.gender,

          birthDate: userData.birthDate
            ? userData.birthDate.toISOString()
            : null,

          birthTime: userData.birthTime,

          occupation: userData.occupation,

          isActive: userData.isActive,

          wallet: userData.wallet
            ? {
                balanceCoins: userData.wallet.balanceCoins,
                lockedCoins: userData.wallet.lockedCoins,
              }
            : null,

          totalSessions,

          completedSessions,

          totalReviews: userData.reviews.length,

          createdAt: userData.createdAt.toISOString(),
          updatedAt: userData.updatedAt.toISOString(),
        };
      } catch (error) {
        console.error("getUserDetails error:", error);
        throw new Error(error.message || "Failed to fetch user details");
      }
    },
    getAstrologerProfile: async (_, __, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        const astrologer = await prisma.astrologer.findUnique({
          where: {
            id: astrologerId,
          },
          include: {
            pricing: true,
            wallet: true,
            reviews: {
              orderBy: {
                createdAt: "desc",
              },
              take: 5,
              select: {
                id: true,
                rating: true,
                comment: true,
                reply: true,
                userName: true,
                createdAt: true,
              },
            },
            addresses: true,
            experiences: true,
            kycDetail: true,
          },
        });

        if (!astrologer) {
          throw new Error("Astrologer profile not found");
        }

        const totalReviews = await prisma.review.count({
          where: {
            astrologerId,
          },
        });

        const totalSessions = await prisma.session.count({
          where: {
            astrologerId,
            status: "COMPLETED",
          },
        });

        return {
          success: true,
          message: "Astrologer profile fetched successfully",
          data: {
            id: astrologer.id,
            profilePic: astrologer.profilePic || "",
            name: astrologer.name || "",
            displayName: astrologer.displayName || "",
            email: astrologer.email || "",
            contactNo: astrologer.contactNo || "",
            about: astrologer.about || "",
            gender: astrologer.gender,
            languages: astrologer.languages || [],
            skills: astrologer.skills || [],
            problems: astrologer.problems || [],
            experience: astrologer.experience || 0,
            rating: astrologer.rating || 0,
            tags: astrologer.tags || "",
            vtags: astrologer.vtags || "",
            status: astrologer.status || false,
            isCallActive: astrologer.isCallActive || false,
            isChatActive: astrologer.isChatActive || false,
            isLiveActive: astrologer.isLiveActive || false,
            isBusy: astrologer.isBusy || false,
            isOnline: astrologer.isOnline || false,
            isPromotional: astrologer.isPromotional || false,
            createdAt: astrologer.createdAt
              ? astrologer.createdAt.toISOString()
              : null,
            totalReviews,
            totalSessions,
            pricing: (astrologer.pricing || []).map((item) => ({
              id: item.id,
              type: item.type,
              price: item.price,
              offerPrice: item.offerPrice,
              commissionPercent: item.commissionPercent,
              isActive: item.isActive,
            })),
            wallet: astrologer.wallet
              ? {
                  balanceCoins: astrologer.wallet.balanceCoins || 0,
                  totalEarned: astrologer.wallet.totalEarned || 0,
                  totalWithdrawn: astrologer.wallet.totalWithdrawn || 0,
                }
              : null,
            recentReviews: (astrologer.reviews || []).map((review) => ({
              id: review.id,
              rating: review.rating,
              comment: review.comment || "",
              reply: review.reply || "",
              userName: review.userName || "",
              createdAt: review.createdAt
                ? review.createdAt.toISOString()
                : null,
            })),
            addresses: astrologer.addresses || [],
            experiences: astrologer.experiences || [],
            kycDetail: astrologer.kycDetail
              ? {
                  accountHolderName:
                    astrologer.kycDetail.accountHolderName || "",
                  accountNumber: astrologer.kycDetail.accountNumber || "",
                  bankName: astrologer.kycDetail.bankName || "",
                  ifsc: astrologer.kycDetail.ifsc || "",
                  branchName: astrologer.kycDetail.branchName || "",
                  panNumber: astrologer.kycDetail.panNumber || "",
                  aadhaarImage: astrologer.kycDetail.aadhaarImage || "",
                  panImage: astrologer.kycDetail.panImage || "",
                  passbookImage: astrologer.kycDetail.passbookImage || "",
                  status: astrologer.kycDetail.status || "PENDING",
                }
              : null,
          },
        };
      } catch (error) {
        console.error("getAstrologerProfile error:", error);
        throw new Error(error.message || "Failed to fetch astrologer profile");
      }
    },

    getAstrologerSessions: async (_, { filter = {} }, { user }) => {
      console.log("\n==============================================");
      console.log("🚀 getAstrologerSessions START");
      console.log("==============================================");

      try {
        // =====================================================
        // STEP 1: AUTH
        // =====================================================
        console.log("STEP 1: Checking user...");

        if (!user) {
          console.error("❌ Unauthorized");
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        console.log("✅ User found");
        console.log("Astrologer ID:", astrologerId);

        // =====================================================
        // STEP 2: FILTER
        // =====================================================
        console.log("\nSTEP 2: Incoming filter:");
        console.log(JSON.stringify(filter, null, 2));

        const {
          page = 1,
          limit = 10,
          userName,
          startDate,
          endDate,
          sessionType,
          source,
        } = filter;

        // =====================================================
        // STEP 3: PAGINATION
        // =====================================================
        const pageNumber = Math.max(1, Number(page) || 1);

        const limitNumber = Math.min(100, Math.max(1, Number(limit) || 10));

        const skip = (pageNumber - 1) * limitNumber;

        console.log("\nSTEP 3: Pagination");
        console.log({
          pageNumber,
          limitNumber,
          skip,
        });

        // =====================================================
        // STEP 4: INITIAL WHERE
        // =====================================================
        const where = {
          astrologerId,
          status: {
            in: ["COMPLETED", "CANCELLED", "ONGOING"],
          },
        };

        console.log("\nSTEP 4: Initial WHERE:");
        console.log(JSON.stringify(where, null, 2));

        // =====================================================
        // STEP 5: SESSION TYPE
        // =====================================================
        if (sessionType) {
          const sessionTypeUpper = String(sessionType).toUpperCase();

          console.log("\nSTEP 5: sessionType:", sessionTypeUpper);

          if (["CHAT", "CALL"].includes(sessionTypeUpper)) {
            where.type = sessionTypeUpper;
          } else {
            console.warn("⚠️ Invalid sessionType:", sessionTypeUpper);
          }
        }

        // =====================================================
        // STEP 6: SOURCE
        // =====================================================
        if (source) {
          const sourceUpper = String(source).toUpperCase();

          console.log("\nSTEP 6: source:", sourceUpper);

          if (["WEB", "ANDROID", "IOS"].includes(sourceUpper)) {
            where.source = sourceUpper;
          } else {
            console.warn("⚠️ Invalid source:", sourceUpper);
          }
        }

        // =====================================================
        // STEP 7: DATE FILTER
        // =====================================================
        if (startDate || endDate) {
          console.log("\nSTEP 7: Processing date filter");

          where.createdAt = {};

          if (startDate) {
            const start = new Date(startDate);

            if (isNaN(start.getTime())) {
              throw new Error(`Invalid startDate: ${startDate}`);
            }

            where.createdAt.gte = start;
          }

          if (endDate) {
            const end = new Date(endDate);

            if (isNaN(end.getTime())) {
              throw new Error(`Invalid endDate: ${endDate}`);
            }

            // Include entire end date
            end.setHours(23, 59, 59, 999);

            where.createdAt.lte = end;
          }

          console.log("Date filter:", where.createdAt);
        }

        // =====================================================
        // STEP 8: USER NAME
        // =====================================================
        if (userName) {
          console.log("\nSTEP 8: userName:", userName);

          where.user = {
            name: {
              contains: String(userName),
              mode: "insensitive",
            },
          };
        }

        // =====================================================
        // STEP 9: FINAL WHERE
        // =====================================================
        console.log("\n==============================================");

        console.log("STEP 9: FINAL WHERE");

        console.log("==============================================");

        console.log(JSON.stringify(where, null, 2));

        // =====================================================
        // STEP 10: COUNT
        // =====================================================
        console.log("\nSTEP 10: BEFORE prisma.session.count()");

        const countStart = Date.now();

        const totalCount = await prisma.session.count({
          where,
        });

        console.log("✅ STEP 10: prisma.session.count() SUCCESS");

        console.log("totalCount:", totalCount);

        console.log("Count duration:", Date.now() - countStart, "ms");

        // =====================================================
        // STEP 11: GET SESSIONS
        // =====================================================
        console.log("\nSTEP 11: BEFORE prisma.session.findMany()");

        const sessionStart = Date.now();

        const sessions = await prisma.session.findMany({
          where,

          include: {
            user: {
              select: {
                id: true,
                name: true,
                mobile: true,
                countryCode: true,
              },
            },

            review: {
              select: {
                rating: true,
                comment: true,
              },
            },
          },

          orderBy: [
            {
              createdAt: "desc",
            },
            {
              id: "desc",
            },
          ],

          skip,
          take: limitNumber,
        });

        console.log("✅ STEP 11: prisma.session.findMany() SUCCESS");

        console.log("Sessions count:", sessions.length);

        console.log("Session query duration:", Date.now() - sessionStart, "ms");

        // =====================================================
        // STEP 12: SESSION INFORMATION
        // =====================================================
        console.log("\nSTEP 12: Session Information:");

        sessions.forEach((session, index) => {
          console.log(`Session ${index + 1}:`, {
            id: session.id,
            userId: session.userId,
            astrologerId: session.astrologerId,
            type: session.type,
            status: session.status,
            roomId: session.roomId,
            source: session.source,
            by: session.by,
            startedAt: session.startedAt,
            endedAt: session.endedAt,
            durationSec: session.durationSec,
            ratePerMin: session.ratePerMin,
            coinsDeducted: session.coinsDeducted,
            coinsEarned: session.coinsEarned,
            commission: session.commission,
          });
        });

        // =====================================================
        // STEP 13: BUILD RESPONSE
        // =====================================================
        console.log("\nSTEP 13: Mapping sessions...");

        const data = sessions.map((session, index) => {
          console.log(
            `Mapping session ${index + 1}/${sessions.length}:`,
            session.id,
          );

          return {
            // =================================================
            // SESSION
            // =================================================
            sessionId: session.id,

            sessionType: session.type,

            status: session.status,

            // =================================================
            // USER
            // =================================================
            userId: session.userId,

            userName: session.user?.name || "",

            userMobile: session.user?.mobile || "",

            userCountryCode: session.user?.countryCode || "",

            // =================================================
            // SESSION IDENTIFIERS
            // =================================================
            roomId: session.roomId || null,

            // =================================================
            // SESSION DETAILS
            // =================================================
            startedAt: session.startedAt
              ? session.startedAt.toISOString()
              : null,

            endedAt: session.endedAt ? session.endedAt.toISOString() : null,

            createdAt: session.createdAt
              ? session.createdAt.toISOString()
              : null,

            // =================================================
            // DURATION
            // =================================================
            durationSec: session.durationSec || 0,

            durationMinutes: session.durationSec
              ? Math.ceil(session.durationSec / 60)
              : 0,

            // =================================================
            // FINANCIAL
            // =================================================
            ratePerMin: session.ratePerMin ?? 0,

            coinsDeducted: session.coinsDeducted ?? 0,

            coinsEarned: session.coinsEarned ?? 0,

            commission: session.commission ?? 0,

            // =================================================
            // SOURCE
            // =================================================
            source: session.source || null,

            by: session.by || null,

            // =================================================
            // REVIEW
            // =================================================
            rating: session.review?.rating ?? null,

            reviewComment: session.review?.comment ?? null,
          };
        });

        console.log("✅ STEP 13: Mapping completed");

        console.log("Response data count:", data.length);

        // =====================================================
        // STEP 14: RESPONSE
        // =====================================================
        const totalPages = Math.ceil(totalCount / limitNumber);

        console.log("\n==============================================");

        console.log("STEP 14: RETURNING RESPONSE");

        console.log("==============================================");

        console.log({
          success: true,
          totalCount,
          currentPage: pageNumber,
          totalPages,
          dataCount: data.length,
        });

        console.log("🎉 getAstrologerSessions COMPLETED");

        return {
          success: true,

          totalCount,

          currentPage: pageNumber,

          totalPages,

          data,
        };
      } catch (error) {
        // =====================================================
        // MAIN ERROR
        // =====================================================
        console.error("\n==============================================");

        console.error("🔥🔥🔥 getAstrologerSessions ERROR 🔥🔥🔥");

        console.error("==============================================");

        console.error("Error name:", error?.name);

        console.error("Error message:", error?.message);

        console.error("Error code:", error?.code);

        console.error("Error meta:", error?.meta);

        console.error("Error stack:", error?.stack);

        console.error("Full error:", error);

        console.error("==============================================");

        throw error;
      }
    },

    getOffers: async (_, __, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        // Get all admin-created offers
        const offers = await prisma.offer.findMany({
          orderBy: {
            createdAt: "desc",
          },
        });

        // Get astrologer's selected offers
        const astrologerOffers = await prisma.astrologerOffer.findMany({
          where: {
            astrologerId,
          },
        });

        const selectedMap = {};

        astrologerOffers.forEach((item) => {
          selectedMap[item.offerId] = item.isActive;
        });

        return {
          success: true,
          message: "Offers fetched successfully",
          data: offers.map((offer) => ({
            id: offer.id,
            offerName: offer.offerName,
            price: offer.price,
            description: offer.description,
            isActive: offer.isActive, // admin status
            selected: selectedMap[offer.id] || false, // astrologer status
            createdAt: offer.createdAt.toISOString(),
            updatedAt: offer.updatedAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("getOffers error:", error);

        throw new Error(error.message || "Failed to fetch offers");
      }
    },
    getRemedies: async () => {
      try {
        const remedies = await prisma.remedy.findMany({
          orderBy: {
            createdAt: "desc",
          },
        });

        return {
          success: true,
          message: "Remedies fetched successfully",

          data: remedies.map((remedy) => ({
            id: remedy.id,

            title: remedy.title,

            description: remedy.description,

            isActive: remedy.isActive,

            createdAt: remedy.createdAt.toISOString(),

            updatedAt: remedy.updatedAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("getRemedies error:", error);

        throw new Error(error.message || "Failed to fetch remedies");
      }
    },
    getSessionRemedies: async (_, { filter = {} }) => {
      try {
        const { page = 1, limit = 10, sessionId, startDate, endDate } = filter;

        const skip = (page - 1) * limit;

        const where = {};

        if (sessionId) {
          where.sessionId = sessionId;
        }

        if (startDate || endDate) {
          where.createdAt = {};

          if (startDate) {
            where.createdAt.gte = new Date(startDate);
          }

          if (endDate) {
            where.createdAt.lte = new Date(endDate);
          }
        }

        const totalCount = await prisma.sessionRemedy.count({
          where,
        });

        const remedies = await prisma.sessionRemedy.findMany({
          where,
          skip,
          take: limit,
          orderBy: {
            createdAt: "desc",
          },
          include: {
            session: {
              select: {
                id: true,
                type: true,
              },
            },
          },
        });

        return {
          success: true,
          message: "Session remedies fetched successfully",

          totalCount,

          currentPage: page,

          totalPages: Math.ceil(totalCount / limit),

          data: remedies.map((r) => ({
            id: r.id,
            sessionId: r.sessionId,
            sessionType: r.session?.type || null,
            remedyText: r.remedyText,
            createdAt: r.createdAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("getSessionRemedies error:", error);
        throw new Error(error.message);
      }
    },
    getKundali: async (_, { requestSessionId }) => {
      const intake = await prisma.intake.findFirst({
        where: {
          chatId: requestSessionId,
        },
      });

      if (!intake) {
        throw new Error("Intake not found");
      }

      if (intake.latitude == null || intake.longitude == null) {
        throw new Error("Birth location coordinates not available");
      }

      const dob = new Date(intake.birthDate);

      const [hour = "0", minute = "0"] = intake.birthTime.split(":");

      const payload = {
        day: dob.getDate(),
        month: dob.getMonth() + 1,
        year: dob.getFullYear(),

        hour: Number(hour),
        min: Number(minute),

        lat: Number(intake.latitude),
        lon: Number(intake.longitude),

        tzone: 5.5,
      };

      const kundaliData = await generateKundali(payload);

      return {
        status: true,
        userId: intake.userId,
        requestType: intake.requestType,
        requestSessionId,
        userName: intake.name,

        data: JSON.stringify({
          user_data: {
            name: intake.name,
            gender: intake.gender,
            birthPlace: intake.birthPlace,
          },

          postData: {
            latitude: intake.latitude,
            longitude: intake.longitude,
          },

          ...kundaliData,
        }),
      };
    },
    getAstrologerFollowersCount: async (_, { astrologerId }, context) => {
      try {
        const totalFollowers = await prisma.astrologerFollow.count({
          where: {
            astrologerId,
          },
        });

        return {
          totalFollowers,
        };
      } catch (error) {
        throw new Error(error.message);
      }
    },
    getAstrologerFollowers: async (
      _,
      { astrologerId, page = 1, limit = 20 },
    ) => {
      try {
        const skip = (page - 1) * limit;

        const [followers, total] = await Promise.all([
          prisma.astrologerFollow.findMany({
            where: {
              astrologerId,
            },
            include: {
              user: {
                select: {
                  id: true,
                  name: true,
                  mobile: true,
                  countryCode: true,
                },
              },
            },
            orderBy: {
              createdAt: "desc",
            },
            skip,
            take: limit,
          }),

          prisma.astrologerFollow.count({
            where: {
              astrologerId,
            },
          }),
        ]);

        return {
          followers: followers.map((item) => ({
            id: item.id,
            userId: item.userId,
            astrologerId: item.astrologerId,
            createdAt: item.createdAt.toISOString(),

            user: item.user
              ? {
                  id: item.user.id,
                  name: item.user.name,
                  mobile: item.user.mobile,
                  countryCode: item.user.countryCode,
                }
              : null,
          })),

          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        };
      } catch (error) {
        console.error("getAstrologerFollowers error:", error);
        throw new Error(error.message);
      }
    },

    getAstrologerAssignedBookedServices: async (
      _,
      { page = 1, limit = 10, bookingStatus, paymentStatus },
      { user },
    ) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;

        const skip = (page - 1) * limit;

        const where = {
          astrologerId,
          ...(bookingStatus && {
            bookingStatus,
          }),
          ...(paymentStatus && {
            paymentStatus,
          }),
        };

        const [bookings, total] = await Promise.all([
          prisma.serviceBooking.findMany({
            where,
            skip,
            take: limit,

            orderBy: {
              createdAt: "desc",
            },

            select: {
              id: true,
              userId: true,
              serviceId: true,
              astrologerId: true,

              name: true,
              //email: true,
              phone: true,

              dob: true,
              //tob: true,
              pob: true,
              gender: true,
              concern: true,

              amount: true,

              paymentStatus: true,
              bookingStatus: true,

              createdAt: true,
              updatedAt: true,
            },
          }),

          prisma.serviceBooking.count({
            where,
          }),
        ]);

        /*
         * Get all unique service IDs from bookings
         */
        const serviceIds = [
          ...new Set(
            bookings.map((booking) => booking.serviceId).filter(Boolean),
          ),
        ];

        /*
         * Fetch services separately.
         *
         * This avoids depending on the Prisma relation
         * between ServiceBooking and Service.
         */
        const services =
          serviceIds.length > 0
            ? await prisma.service.findMany({
                where: {
                  id: {
                    in: serviceIds,
                  },
                },
                select: {
                  id: true,
                  name: true,
                  price: true,
                },
              })
            : [];

        /*
         * Create a lookup map:
         *
         * serviceId -> service
         */
        const serviceMap = new Map(
          services.map((service) => [service.id, service]),
        );

        /*
         * Attach service information to every booking
         */
        const data = bookings.map((booking) => ({
          ...booking,

          service: booking.serviceId
            ? serviceMap.get(booking.serviceId) || null
            : null,
        }));

        return {
          success: true,

          total,

          currentPage: page,

          totalPages: Math.ceil(total / limit),

          limit,

          data,
        };
      } catch (error) {
        console.error("getAstrologerAssignedBookedServices error:", error);

        throw new Error(
          error.message || "Failed to fetch assigned service bookings",
        );
      }
    },

    getAstrologerById: async (_, { astrologerId }) => {
      return await prisma.astrologer.findUnique({
        where: {
          id: astrologerId,
        },
      });
    },
    getAstrologerAnalytics: async (_, { astrologerId }) => {
      try {
        const astrologer = await prisma.astrologer.findUnique({
          where: { id: astrologerId },
          select: {
            rating: true,
          },
        });

        if (!astrologer) {
          throw new Error("Astrologer not found");
        }

        const [wallet, followersCount, totalChats, totalCalls, sessions] =
          await Promise.all([
            prisma.astrologerWallet.findUnique({
              where: {
                astrologerId,
              },
              select: {
                totalEarned: true,
              },
            }),

            prisma.astrologerFollow.count({
              where: {
                astrologerId,
              },
            }),

            prisma.session.count({
              where: {
                astrologerId,
                type: "CHAT",
                status: "COMPLETED",
              },
            }),

            prisma.session.count({
              where: {
                astrologerId,
                type: "CALL",
                status: "COMPLETED",
              },
            }),

            prisma.session.findMany({
              where: {
                astrologerId,
                status: "COMPLETED",

                // only current year
                createdAt: {
                  gte: new Date(new Date().getFullYear(), 0, 1),
                  lte: new Date(),
                },
              },

              select: {
                type: true,
                coinsEarned: true,
                createdAt: true,
              },
            }),
          ]);

        const currentYear = new Date().getFullYear();
        const currentMonth = new Date().getMonth();

        const monthNames = [
          "Jan",
          "Feb",
          "Mar",
          "Apr",
          "May",
          "Jun",
          "Jul",
          "Aug",
          "Sep",
          "Oct",
          "Nov",
          "Dec",
        ];

        // Initialize Jan -> Current Month
        const monthlyData = [];

        for (let i = 0; i <= currentMonth; i++) {
          monthlyData.push({
            month: monthNames[i],
            earnings: 0,
            chats: 0,
            calls: 0,
          });
        }

        // Fill actual data
        sessions.forEach((session) => {
          const sessionDate = new Date(session.createdAt);

          if (sessionDate.getFullYear() !== currentYear) return;

          const monthIndex = sessionDate.getMonth();

          monthlyData[monthIndex].earnings += session.coinsEarned || 0;

          if (session.type === "CHAT") {
            monthlyData[monthIndex].chats += 1;
          }

          if (session.type === "CALL") {
            monthlyData[monthIndex].calls += 1;
          }
        });

        return {
          totalEarnings: wallet?.totalEarned || 0,
          totalFollowers: followersCount,
          totalChats,
          totalCalls,
          averageRating: astrologer.rating || 0,
          monthlyData,
        };
      } catch (error) {
        console.error("getAstrologerAnalytics Error:", error);
        throw new Error(error.message);
      }
    },
    getAstrologerNotices: async (_, { astrologerId }) => {
      try {
        const now = new Date();

        const notices = await prisma.notice.findMany({
          where: {
            isActive: true,

            OR: [
              {
                targetType: "ALL",
              },
              {
                targetType: "SELECTED",
                astrologers: {
                  some: {
                    astrologerId,
                  },
                },
              },
            ],

            AND: [
              {
                OR: [{ startDate: null }, { startDate: { lte: now } }],
              },
              {
                OR: [{ endDate: null }, { endDate: { gte: now } }],
              },
            ],
          },

          orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
        });

        return notices;
      } catch (error) {
        console.error("getAstrologerNotices Error:", error);
        throw new Error(error.message);
      }
    },
    getLiveStreams: async () => {
      try {
        const streams = await prisma.liveStream.findMany({
          where: {
            status: {
              in: ["LIVE", "SCHEDULED"],
            },
          },

          include: {
            astrologer: {
              select: {
                id: true,
                name: true,
                displayName: true,
                profilePic: true,
                rating: true,
              },
            },
          },

          orderBy: [
            {
              scheduledAt: "asc",
            },
          ],
        });

        return streams.sort((a, b) => {
          if (a.status === "LIVE" && b.status !== "LIVE") return -1;
          if (a.status !== "LIVE" && b.status === "LIVE") return 1;
          return 0;
        });
      } catch (error) {
        console.error("getLiveStreams Error:", error);
        throw new Error(error.message);
      }
    },

    joinLive: async (_, { channelName, role }, { user }) => {
      try {
        // STEP 1: Authenticate the caller.
        if (!user) {
          throw new GraphQLError("Unauthorized", {
            extensions: {
              code: "UNAUTHENTICATED",
            },
          });
        }

        if (!["publisher", "subscriber"].includes(role)) {
          throw new Error("Invalid Agora role");
        }

        // STEP 2: Find the active stream.
        const stream = await prisma.liveStream.findFirst({
          where: {
            channelName,
            status: "LIVE",
          },
        });

        if (!stream) {
          throw new Error("Live stream not found");
        }

        // STEP 3: Only the owner astrologer may publish.
        if (role === "publisher" && user.id !== stream.astrologerId) {
          throw new GraphQLError(
            "Only the astrologer who owns this stream can publish",
            {
              extensions: {
                code: "FORBIDDEN",
              },
            },
          );
        }

        const appId = process.env.AGORA_APP_ID;
        const chatAppKey = process.env.AGORA_CHAT_APPKEY;
        console.log(
          "appId,chatAppKey========================",
          appId,
          chatAppKey,
        );

        if (!appId) {
          throw new Error("AGORA_APP_ID is not configured");
        }

        if (!chatAppKey) {
          throw new Error("AGORA_CHAT_APPKEY is not configured");
        }

        // STEP 4: Register the astrologer as the room owner if needed.
        const astrologerChatUsername = `astrologer_${stream.astrologerId}`;

        await registerAgoraChatUser({
          username: astrologerChatUsername,
          nickname: astrologerChatUsername,
        });

        // STEP 5: Reuse the saved Chat room.
        let chatRoomId = stream.chatRoomId;
        console.log("chatRoomId-----------:", chatRoomId);

        // Fallback for live streams created before this integration.
        if (!chatRoomId) {
          const room = await createAgoraChatRoom({
            name: `live_${stream.id}`,
            description: `Live chat for ${stream.title}`,
            maxusers: 100,
            owner: astrologerChatUsername,
          });

          chatRoomId = room?.id || room?.chatroomid || room?.chatroomId || null;

          if (!chatRoomId) {
            throw new Error("Failed to create Agora Chat room");
          }

          await prisma.liveStream.update({
            where: {
              id: stream.id,
            },
            data: {
              chatRoomId,
            },
          });
        }

        // STEP 6: Use the caller's own Chat identity.
        // Astrologer: astro_<astrologer database ID>
        // Viewer:     user_<user database ID>
        const chatUserId =
          role === "publisher" ? astrologerChatUsername : `user_${user.id}`;

        // Register the caller if this is their first Chat login.
        console.log("chatUserId------------------", chatUserId);
        await registerAgoraChatUser({
          username: chatUserId,
          nickname: user.name || chatUserId,
        });

        // STEP 7: Generate the RTC token.
        const uid = Math.floor(Math.random() * 100000) + 1;

        const rtcToken = generateRtcToken({
          channelName,
          uid,
          role,
        });

        if (!rtcToken) {
          throw new Error("Failed to generate Agora RTC token");
        }

        // STEP 8: Generate a Chat token for the caller's own account.
        const chatToken = await generateAgoraChatUserToken(chatUserId);

        if (!chatToken) {
          throw new Error("Failed to generate Agora Chat token");
        }

        // STEP 9: Return credentials and the shared room ID.
        return {
          appId,
          channelName,
          uid,
          rtcToken,
          chatUserId,
          chatToken,
          chatRoomId,
          chatAppKey,
        };
      } catch (error) {
        console.error("joinLive error:", {
          message: error.message,
          code: error.extensions?.code,
        });

        throw error;
      }
    },
    getMyScheduledLives: async (_, __, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const now = new Date();

        return await prisma.liveStream.findMany({
          where: {
            astrologerId: user.id,
            status: "SCHEDULED",
            scheduledEndAt: {
              gt: now,
            },
          },
          orderBy: {
            scheduledAt: "asc",
          },
        });
      } catch (error) {
        console.error("getMyScheduledLives Error:", error);

        throw new Error(error.message || "Failed to fetch scheduled lives");
      }
    },

    getCurrentChatMessages: async (_, { roomId }, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        return await getChatMessages(roomId);
      } catch (error) {
        console.error("getSessionMessages:", error);
        throw new Error(error.message || "Failed to fetch messages");
      }
    },
    getRemediesForChat: async (_, __, { user }) => {
      console.log("USER:", user);

      try {
        const remedies = await prisma.remedy.findMany({
          where: {
            isActive: true,
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        console.log("REMEDIES:", remedies);

        return {
          success: true,
          message: "Remedies fetched successfully",
          data: remedies.map((r) => ({
            id: r.id,
            title: r.title,
            description: r.description,
            isActive: r.isActive,
            createdAt: r.createdAt.toISOString(),
            updatedAt: r.updatedAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("FULL ERROR:", error);
        throw error;
      }
    },

    getAstrologerAppVersion: async (_, { platform }, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const appVersion = await prisma.appVersion.findFirst({
          where: {
            appType: "ASTROLOGER",
            platform: platform.toUpperCase(),
          },
        });

        if (!appVersion) {
          return {
            success: false,
            message: "App version not found",
            data: null,
          };
        }

        return {
          success: true,
          message: "App version fetched successfully",
          data: {
            id: appVersion.id,
            appType: appVersion.appType,
            platform: appVersion.platform,
            latestVersion: appVersion.latestVersion,
            minimumVersion: appVersion.minimumVersion,
            forceUpdate: appVersion.forceUpdate,
            maintenanceMode: appVersion.maintenanceMode,
            maintenanceMessage: appVersion.maintenanceMessage,
            playStoreUrl: appVersion.playStoreUrl,
            appStoreUrl: appVersion.appStoreUrl,
            releaseNotes: appVersion.releaseNotes,
            createdAt: appVersion.createdAt.toISOString(),
            updatedAt: appVersion.updatedAt.toISOString(),
          },
        };
      } catch (error) {
        console.error("getAstrologerAppVersion error:", error);
        console.error("getAstrologerAppVersion error:");

        throw new Error(error.message || "Failed to fetch app version");
      }
    },

    getCurrentAstrologer: async (_, __, { user }) => {
      if (!user) {
        throw new GraphQLError("Unauthorized", {
          extensions: {
            code: "UNAUTHENTICATED",
          },
        });
      }

      return prisma.astrologer.findUnique({
        where: {
          id: user.id,
        },
        select: {
          name: true,
          contactNo: true,
        },
      });
    },

    getPreviousRemedies: async (_, { userId }, { user }) => {
      try {
        // Authenticate astrologer
        if (!user) {
          throw new Error("Unauthorized");
        }

        if (!userId) {
          throw new Error("User ID is required");
        }

        const astrologerId = user.id;

        // Fetch previous remedies for this astrologer-user combination
        const remedies = await prisma.sessionRemedy.findMany({
          where: {
            session: {
              userId: userId,
              astrologerId: astrologerId,
            },
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        return remedies;
      } catch (error) {
        console.error("getPreviousRemedies Error:", error);

        throw new Error(error.message || "Failed to fetch previous remedies");
      }
    },

    getPendingLiveInteractions: async (_, { liveStreamId }, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        if (!liveStreamId) {
          throw new Error("Live stream ID is required");
        }

        const astrologerId = user.id;

        // Verify that the live stream belongs to this astrologer
        const liveStream = await prisma.liveStream.findFirst({
          where: {
            id: liveStreamId,
            astrologerId,
            isDeleted: false,
          },
        });

        if (!liveStream) {
          throw new Error("Live stream not found or access denied");
        }

        if (liveStream.status !== "LIVE") {
          return [];
        }

        // Fetch pending interaction requests
        const requests = await prisma.liveInteractionRequest.findMany({
          where: {
            liveStreamId,
            astrologerId,
            status: "PENDING",
          },
          orderBy: {
            requestedAt: "asc",
          },
        });

        return requests;
      } catch (error) {
        console.error("getPendingLiveInteractions Error:", error);

        throw new Error(
          error.message || "Failed to fetch pending live interactions",
        );
      }
    },

    getMyLiveInteractionHistory: async (_, { searchInput = {} }, { user }) => {
      try {
        // =====================================================
        // 1. Authentication
        // =====================================================

        if (!user?.id) {
          throw new Error("Unauthorized");
        }

        // Logged-in astrologer ID
        const astrologerId = user.id;

        // =====================================================
        // 2. Search input
        // =====================================================

        const {
          query,
          sessionId,
          userName,
          status,
          interactionType,
          filterType,
          startDate,
          endDate,
          page = 1,
          limit = 10,
        } = searchInput;

        // =====================================================
        // 3. Pagination
        // =====================================================

        const safePage = Math.max(Number(page) || 1, 1);

        const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);

        const skip = (safePage - 1) * safeLimit;

        // =====================================================
        // 4. Base WHERE
        // =====================================================

        // Always fetch records belonging to the logged-in astrologer.
        const where = {
          astrologerId,
        };

        if (sessionId?.trim()) {
          where.id = sessionId.trim();
        }

        if (status) {
          where.status = status;
        }

        if (interactionType) {
          where.interactionType = interactionType;
        }

        // =====================================================
        // 5. Search filters
        // =====================================================

        const searchFilters = [];

        if (query?.trim()) {
          const searchValue = query.trim();

          searchFilters.push(
            {
              id: {
                contains: searchValue,
                mode: "insensitive",
              },
            },
            {
              user: {
                name: {
                  contains: searchValue,
                  mode: "insensitive",
                },
              },
            },
          );
        }

        if (userName?.trim()) {
          searchFilters.push({
            user: {
              name: {
                contains: userName.trim(),
                mode: "insensitive",
              },
            },
          });
        }

        if (searchFilters.length > 0) {
          where.AND = [
            {
              OR: searchFilters,
            },
          ];
        }

        // =====================================================
        // 6. Date filters (IST)
        // =====================================================

        let start;
        let end;

        const now = new Date();

        const istDate = new Date(
          now.toLocaleString("en-US", {
            timeZone: "Asia/Kolkata",
          }),
        );

        const year = istDate.getFullYear();
        const month = istDate.getMonth();
        const day = istDate.getDate();

        const todayStart = new Date(
          `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(
            2,
            "0",
          )}T00:00:00+05:30`,
        );

        switch (filterType) {
          case "TODAY": {
            start = todayStart;

            end = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);

            break;
          }

          case "WEEK": {
            start = new Date(todayStart);
            start.setUTCDate(start.getUTCDate() - 6);

            end = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);

            break;
          }

          case "MONTH": {
            start = new Date(todayStart);
            start.setUTCMonth(start.getUTCMonth() - 1);

            end = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);

            break;
          }

          case "YEAR": {
            start = new Date(todayStart);
            start.setUTCFullYear(start.getUTCFullYear() - 1);

            end = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);

            break;
          }

          case "CUSTOM": {
            if (startDate) {
              start = new Date(`${startDate}T00:00:00+05:30`);
            }

            if (endDate) {
              end = new Date(
                new Date(`${endDate}T00:00:00+05:30`).getTime() +
                  24 * 60 * 60 * 1000,
              );
            }

            break;
          }

          default:
            break;
        }

        if (start || end) {
          where.createdAt = {};

          if (start) {
            where.createdAt.gte = start;
          }

          if (end) {
            where.createdAt.lt = end;
          }
        }

        // =====================================================
        // 7. Fetch interaction history
        // =====================================================

        const [requests, totalCount, aggregate, audioCount, videoCount] =
          await Promise.all([
            prisma.liveInteractionRequest.findMany({
              where,

              include: {
                user: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },

              orderBy: {
                createdAt: "desc",
              },

              skip,
              take: safeLimit,
            }),

            prisma.liveInteractionRequest.count({
              where,
            }),

            prisma.liveInteractionRequest.aggregate({
              where,

              _sum: {
                chargedCoins: true,
                astrologerEarned: true,
              },
            }),

            prisma.liveInteractionRequest.count({
              where: {
                ...where,
                interactionType: "AUDIO",
              },
            }),

            prisma.liveInteractionRequest.count({
              where: {
                ...where,
                interactionType: "VIDEO",
              },
            }),
          ]);

        // =====================================================
        // 8. Format response
        // =====================================================

        const formattedData = requests.map((item) => ({
          sessionId: item.id,

          liveStreamId: item.liveStreamId,

          userId: item.userId,

          userName: item.user?.name || "",

          astrologerId: item.astrologerId,

          interactionType: item.interactionType,

          status: item.status,

          ratePerMin: Number(item.ratePerMin || 0),

          chargedCoins: Number(item.chargedCoins || 0),

          astrologerEarned: Number(item.astrologerEarned || 0),

          durationSeconds: item.durationSeconds || 0,

          billableMinutes: item.billableMinutes || 0,

          requestedAt: item.requestedAt?.toISOString() || null,

          acceptedAt: item.acceptedAt?.toISOString() || null,

          startedAt: item.startedAt?.toISOString() || null,

          endedAt: item.endedAt?.toISOString() || null,

          createdAt: item.createdAt.toISOString(),
        }));

        // =====================================================
        // 9. Return response
        // =====================================================

        return {
          data: formattedData,

          totalCount,

          currentPage: safePage,

          totalPages: Math.ceil(totalCount / safeLimit),

          totalCoinsCollected: Number(aggregate?._sum?.chargedCoins || 0),

          totalAstrologerEarnings: Number(
            aggregate?._sum?.astrologerEarned || 0,
          ),

          totalAudioCalls: audioCount,

          totalVideoCalls: videoCount,
        };
      } catch (error) {
        console.error("getMyLiveInteractionHistory error:", error);

        throw new Error(
          error.message ||
            "Failed to fetch astrologer live interaction history",
        );
      }
    },

    // =====================================================
// GET ACTIVE CHAT BY ASTROLOGER ID
// =====================================================

getActiveChatByAstrologerId: async (
  _,
  __,
  { user }
) => {
  try {
    // =====================================================
    // 1. AUTHENTICATION
    // =====================================================

    if (!user?.id) {
      throw new Error("Unauthorized");
    }

    // =====================================================
    // 2. GET LOGGED-IN ASTROLOGER ID
    // =====================================================

    const astrologerId = user.id;

    // =====================================================
    // 3. FETCH ACTIVE CHAT OR CALL
    // =====================================================

    const response =
      await getActiveChatByAstrologerIdService(
        astrologerId
      );

    return response;
  } catch (error) {
    console.error(
      "getActiveChatByAstrologerId error:",
      error
    );

    throw new Error(
      error.message ||
        "Failed to fetch active chat or call"
    );
  }
},
  },

  Mutation: {
    requestAstrologerOtp: async (_, { contactNo }) => {
      return requestOtpService(contactNo);
    },

    verifyAstrologerOtp: async (_, { contactNo, otp }, { res }) => {
      return verifyOtpService(contactNo, otp, res);
    },

    logoutAstrologer: async (_, __, { req, res }) => {
      await logoutService(req, res);

      return {
        message: "Logged out successfully",

        success: true,
      };
    },

    refreshAstrologerToken: async (_, __, { req, res }) => {
      return refreshTokenService(req, res);
    },
    replyToReview: async (_, { reviewId, reply }, { user }) => {
      try {
        /* =====================================
       AUTH CHECK
    ===================================== */
        if (!user) {
          throw new Error("Unauthorized");
        }

        /* =====================================
       FIND REVIEW
    ===================================== */
        const review = await prisma.review.findUnique({
          where: {
            id: reviewId,
          },
        });

        if (!review) {
          throw new Error("Review not found");
        }

        /* =====================================
       SECURITY CHECK
    ===================================== */
        if (review.astrologerId !== user.id) {
          throw new Error("Access denied");
        }

        /* =====================================
       UPDATE REVIEW
    ===================================== */
        await prisma.review.update({
          where: {
            id: reviewId,
          },

          data: {
            reply,
          },
        });

        return {
          success: true,

          message: "Reply added successfully",
        };
      } catch (error) {
        console.error("replyToReview error:", error);

        throw new Error(error.message || "Failed to reply to review");
      }
    },
    updateOfferStatus: async (_, { offerId, isActive }, { user }) => {
      try {
        // Authentication check
        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologerId = user.id;
        // Check if offer exists
        const offer = await prisma.offer.findUnique({
          where: {
            id: offerId,
          },
        });

        if (!offer) {
          throw new Error("Offer not found");
        }

        // Check if offer is enabled by admin
        // if (!offer.isActive) {
        //   throw new Error(
        //     "This offer has been disabled by admin"
        //   );
        // }

        let updateResult = null;

        // Only one active offer per astrologer
        if (isActive) {
          updateResult = await prisma.astrologerOffer.updateMany({
            where: {
              astrologerId,
              isActive: true,
            },
            data: {
              isActive: false,
            },
          });
        }

        // Create or update astrologer's offer
        const astrologerOffer = await prisma.astrologerOffer.upsert({
          where: {
            astrologerId_offerId: {
              astrologerId,
              offerId,
            },
          },
          update: {
            isActive,
          },
          create: {
            astrologerId,
            offerId,
            isActive,
          },
        });

        return {
          success: true,
          message: isActive
            ? "Offer activated successfully"
            : "Offer deactivated successfully",
        };
      } catch (error) {
        console.error("updateOfferStatus error:", error);

        throw new Error(error.message || "Failed to update offer status");
      }
    },
    sendRemedy: async (_, { sessionId, remedyText }, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const session = await prisma.session.findUnique({
          where: {
            id: sessionId,
          },
        });

        if (!session) {
          throw new Error("Session not found");
        }

        if (session.astrologerId !== user.id) {
          throw new Error("Access denied");
        }

        await prisma.sessionRemedy.create({
          data: {
            sessionId,
            remedyText,
          },
        });

        return {
          success: true,
          message: "Remedy sent successfully",
        };
      } catch (error) {
        console.error("sendRemedy error:", error);
        throw new Error(error.message);
      }
    },
 toggleAstrologerService: async (
  _,
  { astrologerId, serviceType, status },
  { user },
) => {
  if (!user) {
    throw new Error("Unauthorized");
  }

  const fieldMap = {
    CHAT: "isChatActive",
    CALL: "isCallActive",
    LIVE: "isLiveActive",
    PROMOTIONAL: "isPromotional",
  };

  const field = fieldMap[serviceType];

  if (!field) {
    throw new Error("Invalid service type");
  }

  // Fetch Global Availability
  const astrologer = await prisma.astrologer.findUnique({
    where: {
      id: astrologerId,
    },
    select: {
      isGlobalChat: true,
      isGlobalCall: true,
    },
  });

  if (!astrologer) {
    throw new Error("Astrologer not found");
  }

  // Global Chat ON => Online Chat cannot be enabled
  if (serviceType === "CHAT" && status && astrologer.isGlobalChat) {
    throw new Error("Chat is disabled because Global Chat is enabled");
  }

  // Global Call ON => Online Call cannot be enabled
  if (serviceType === "CALL" && status && astrologer.isGlobalCall) {
    throw new Error("Call is disabled because Global Call is enabled");
  }

  await prisma.astrologer.update({
    where: {
      id: astrologerId,
    },
    data: {
      [field]: status,
    },
  });

  return {
    success: true,
    message: `${serviceType} ${
      status ? "enabled" : "disabled"
    } successfully`,
  };
},
    startLiveToggleServices: async (
      _,
      { astrologerId, serviceType, status },
      { user },
    ) => {
      if (!user) {
        throw new Error("Unauthorized");
      }

      const fieldMap = {
        CHAT: "isChatActive",
        CALL: "isCallActive",
        LIVE: "isLiveActive",
        PROMOTIONAL: "isPromotional",
      };

      const field = fieldMap[serviceType];

      if (!field) {
        throw new Error("Invalid service type");
      }

      const updateData = {
        [field]: status,
      };

      // When LIVE is enabled, disable CALL and CHAT automatically.
      if (serviceType === "LIVE" && status === true) {
        updateData.isChatActive = false;
        updateData.isCallActive = false;
      }
      if (serviceType === "LIVE" && status === false) {
        updateData.isChatActive = true;
        updateData.isCallActive = true;
      }

      await prisma.astrologer.update({
        where: {
          id: astrologerId,
        },
        data: updateData,
      });

      return {
        success: true,
        message:
          serviceType === "LIVE" && status
            ? "LIVE enabled successfully. CHAT and CALL disabled."
            : `${serviceType} ${status ? "enabled" : "disabled"} successfully`,
      };
    },

    startLive: async (_, { title }, { user }) => {
  try {
    // 1. Validate authentication
    if (!user?.id) {
      throw new Error("Unauthorized");
    }

    if (!title?.trim()) {
      throw new Error("Live title is required");
    }

    // 2. Fetch astrologer details
    const astrologer = await prisma.astrologer.findUnique({
      where: {
        id: user.id,
      },
      select: {
        id: true,
        name: true,
        displayName: true,
      },
    });

    if (!astrologer) {
      throw new Error("Astrologer not found");
    }

    // 3. Prevent multiple active live streams
    const existingLive = await prisma.liveStream.findFirst({
      where: {
        astrologerId: user.id,
        status: "LIVE",
        isDeleted: false,
      },
    });

    if (existingLive) {
      throw new Error("You already have an active live stream");
    }

    // 4. Find the next scheduled stream
    const scheduledStream = await prisma.liveStream.findFirst({
      where: {
        astrologerId: user.id,
        status: "SCHEDULED",
        isDeleted: false,
      },
      orderBy: {
        scheduledAt: "asc",
      },
    });

    // 5. Validate scheduled time
    if (scheduledStream?.scheduledAt) {
      const scheduledTimestamp = scheduledStream.scheduledAt.getTime();
      const currentTimestamp = Date.now();

      console.log("Scheduled date from DB:", scheduledStream.scheduledAt);
      console.log("Current date:", new Date());

      if (currentTimestamp < scheduledTimestamp) {
        const scheduledIST = scheduledStream.scheduledAt.toLocaleString(
          "en-IN",
          {
            timeZone: "Asia/Kolkata",
            dateStyle: "medium",
            timeStyle: "short",
          },
        );

        throw new Error(
          `You cannot start the live stream before its scheduled time: ${scheduledIST}`,
        );
      }
    }

    const streamTitle = scheduledStream?.title || title.trim();

    // 6. Agora Chat username
    const chatUsername = `astro_${astrologer.id}`;

    // 7. Register astrologer in Agora Chat
    await registerAgoraChatUser({
      username: chatUsername,
      nickname:
        astrologer.displayName || astrologer.name || chatUsername,
    });

    // 8. Reuse existing chat room if available
    let chatRoomId = scheduledStream?.chatRoomId || null;

    if (!chatRoomId) {
      const room = await createAgoraChatRoom({
        name: `live_${astrologer.id}_${Date.now()}`,
        description: `Live chat for ${streamTitle}`,
        maxusers: 100,
        owner: chatUsername,
      });

      chatRoomId =
        room?.id ||
        room?.chatroomid ||
        room?.chatroomId ||
        null;

      if (!chatRoomId) {
        throw new Error("Agora Chat room creation failed");
      }
    }

    // 9. Update scheduled stream or create a new stream
    let liveStream;

    if (scheduledStream) {
      liveStream = await prisma.liveStream.update({
        where: {
          id: scheduledStream.id,
        },
        data: {
          status: "LIVE",
          startedAt: new Date(),
          chatRoomId,
        },
      });
    } else {
      liveStream = await prisma.liveStream.create({
        data: {
          astrologerId: astrologer.id,
          title: streamTitle,
          channelName: `astro-${astrologer.id}-${Date.now()}`,
          status: "LIVE",
          startedAt: new Date(),
          chatRoomId,
        },
      });
    }

    console.log(
      "[Start Live] Live stream started:",
      liveStream.id,
    );

    // =====================================================
    // 10. Send LIVE STARTED notification to all followers
    // =====================================================

    (async () => {
      try {
        console.log(
          "[Live Notification] Fetching followers:",
          astrologer.id,
        );

        const followers = await prisma.astrologerFollow.findMany({
          where: {
            astrologerId: astrologer.id,
          },
          select: {
            userId: true,
            user: {
              select: {
                playerId: true,
              },
            },
          },
        });

        console.log(
          "[Live Notification] Total followers:",
          followers.length,
        );

        const notificationFollowers = followers.map((follower) => ({
          userId: follower.userId,
          playerId: follower.user?.playerId || null,
        }));

        // Send notification without delaying the live-start response
        const notificationResult =
          await sendLiveStartedNotification(
            astrologer,
            liveStream,
            notificationFollowers,
          );

        console.log(
          "[Live Notification] Result:",
          notificationResult,
        );
      } catch (notificationError) {
        console.error(
          "[Live Notification] Failed:",
          notificationError.message,
        );
      }
    })();

    // 11. Return live stream
    return liveStream;
  } catch (error) {
    console.error("startLive error:", {
      message: error.message,
    });

    throw new Error(error.message || "Failed to start live stream");
  }
},

    endLive: async (_, { streamId }, { user }) => {
      if (!user) {
        throw new Error("Unauthorized");
      }

      const stream = await prisma.liveStream.findUnique({
        where: {
          id: streamId,
        },
      });

      if (!stream) {
        throw new Error("Stream not found");
      }

      if (stream.astrologerId !== user.id) {
        throw new Error("Access denied");
      }

      await prisma.liveStream.update({
        where: {
          id: streamId,
        },
        data: {
          status: "ENDED",
          endedAt: new Date(),
        },
      });

      return true;
    },

    scheduleLive: async (
  _,
  { title, scheduledAt, scheduledEndAt },
  { user },
) => {
  try {
    // =============================================
    // 1. Authentication
    // =============================================

    if (!user?.id) {
      throw new Error("Unauthorized");
    }

    // =============================================
    // 2. Validate input
    // =============================================

    if (!title?.trim()) {
      throw new Error("Live title is required");
    }

    if (!scheduledAt || !scheduledEndAt) {
      throw new Error(
        "Scheduled start time and end time are required",
      );
    }

    const scheduleDate = new Date(scheduledAt);
    const scheduleEndDate = new Date(scheduledEndAt);

    if (Number.isNaN(scheduleDate.getTime())) {
      throw new Error("Invalid scheduled start date");
    }

    if (Number.isNaN(scheduleEndDate.getTime())) {
      throw new Error("Invalid scheduled end date");
    }

    const now = new Date();

    if (scheduleDate <= now) {
      throw new Error("Scheduled start time must be in the future");
    }

    if (scheduleEndDate <= scheduleDate) {
      throw new Error(
        "Scheduled end time must be later than the start time",
      );
    }

    // =============================================
    // 3. Create scheduled live stream
    // =============================================

    const stream = await prisma.liveStream.create({
      data: {
        astrologerId: user.id,
        title: title.trim(),
        channelName: `astro-${user.id}-${Date.now()}`,
        status: "SCHEDULED",
        scheduledAt: scheduleDate,
        scheduledEndAt: scheduleEndDate,
      },
    });

    console.log(
      `[Schedule Live] Live stream created: ${stream.id}`,
    );

    // =============================================
    // 4. Send notifications asynchronously
    // =============================================

    void (async () => {
      try {
        // -----------------------------------------
        // 4.1 Fetch astrologer details
        // -----------------------------------------

        const astrologer = await prisma.astrologer.findUnique({
          where: {
            id: user.id,
          },
          select: {
            id: true,
            name: true,
            displayName: true,
          },
        });

        if (!astrologer) {
          console.error(
            `[Schedule Live] Astrologer not found: ${user.id}`,
          );
          return;
        }

        // -----------------------------------------
        // 4.2 Fetch followers and their player IDs
        // -----------------------------------------

        const followers = await prisma.astrologerFollow.findMany({
          where: {
            astrologerId: user.id,
          },
          select: {
            userId: true,

            user: {
              select: {
                playerId: true,
              },
            },
          },
        });

        console.log("followers---------------------: ",followers);
       
        console.log(
          `[Schedule Live] Total followers found: ${followers.length}`,
        );

        if (followers.length === 0) {
          console.log(
            "[Schedule Live] No followers found. Notifications skipped.",
          );
          return;
        }

        // -----------------------------------------
        // 4.3 Prepare follower notification data
        // -----------------------------------------

        const notificationFollowers = followers.map((follower) => ({
          userId: follower.userId,
          playerId: follower.user?.playerId || null,
        }));

        console.log("notificationFollowers----------111111111111",notificationFollowers);

        // -----------------------------------------
        // 4.4 Send OneSignal notifications
        // -----------------------------------------

        const notificationResult =
          await sendScheduledLiveNotification(
            astrologer,
            stream,
            notificationFollowers,
          );

        console.log(
          "[Schedule Live] Notification result:",
          notificationResult,
        );
      } catch (notificationError) {
        console.error(
          "[Schedule Live] Failed to notify followers:",
          notificationError,
        );
      }
    })();

    // =============================================
    // 5. Return scheduled live stream
    // =============================================

    return stream;
  } catch (error) {
    console.error("[Schedule Live] Error:", error);

    throw new Error(
      error.message || "Failed to schedule live",
    );
  }
},

    uploadFile: async (_, { file }, { user }) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        const { createReadStream, filename, mimetype } = await file;

        // Allow only images
        if (!mimetype.startsWith("image/")) {
          throw new Error("Only image files are allowed");
        }

        const ext = path.extname(filename);
        const newFileName = `${Date.now()}-${Math.random()
          .toString(36)
          .substring(2, 8)}${ext}`;

        // Upload directory from .env
        const uploadDir =
          process.env.UPLOAD_DIR || path.join(__dirname, "..", "uploads");

        if (!fs.existsSync(uploadDir)) {
          fs.mkdirSync(uploadDir, { recursive: true });
        }

        const uploadPath = path.join(uploadDir, newFileName);

        await new Promise((resolve, reject) => {
          const stream = createReadStream();
          const out = fs.createWriteStream(uploadPath);

          stream.pipe(out);

          out.on("finish", resolve);
          out.on("error", reject);
          stream.on("error", reject);
        });

        // Public URL returned to frontend/Redis
        const baseUrl = process.env.UPLOAD_BASE_URL;

        const fileUrl = `${baseUrl}/${newFileName}`;

        return {
          success: true,
          message: "File uploaded successfully",
          url: fileUrl,
          filename: newFileName,
        };
      } catch (error) {
        console.error("uploadFile error:", error);
        throw new Error(error.message || "Upload failed");
      }
    },

    // ============================================
    // UPDATE SCHEDULED LIVE
    // ============================================

    updateScheduledLive: async (
      _,
      { id, title, scheduledAt, scheduledEndAt },
      { user },
    ) => {
      try {
        if (!user) {
          throw new Error("Unauthorized");
        }

        if (!id) {
          throw new Error("Live stream ID is required");
        }

        if (!title?.trim()) {
          throw new Error("Live title is required");
        }

        const existingLive = await prisma.liveStream.findFirst({
          where: {
            id,
            astrologerId: user.id,
          },
        });

        if (!existingLive) {
          throw new Error("Scheduled live not found");
        }

        if (existingLive.status !== "SCHEDULED") {
          throw new Error("Only scheduled lives can be edited");
        }

        const scheduleDate = new Date(scheduledAt);
        const scheduleEndDate = new Date(scheduledEndAt);

        if (Number.isNaN(scheduleDate.getTime())) {
          throw new Error("Invalid scheduled start date");
        }

        if (Number.isNaN(scheduleEndDate.getTime())) {
          throw new Error("Invalid scheduled end date");
        }

        if (scheduleDate <= new Date()) {
          throw new Error("Scheduled start time must be in the future");
        }

        if (scheduleEndDate <= scheduleDate) {
          throw new Error(
            "Scheduled end time must be later than the start time",
          );
        }

        return await prisma.liveStream.update({
          where: {
            id: existingLive.id,
          },
          data: {
            title: title.trim(),
            scheduledAt: scheduleDate,
            scheduledEndAt: scheduleEndDate,
          },
        });
      } catch (error) {
        console.error("updateScheduledLive Error:", error);

        throw new Error(error.message || "Failed to update scheduled live");
      }
    },

    // ============================================
    // DELETE SCHEDULED LIVE
    // ============================================

    deleteScheduledLive: async (_, { id }, context) => {
      if (!context.user?.id) {
        throw new Error("Authentication required");
      }

      // Verify that this scheduled stream belongs to the astrologer.

      const existingLive = await prisma.liveStream.findFirst({
        where: {
          id,
          astrologerId: context.user.id,
          status: "SCHEDULED",
        },
      });

      if (!existingLive) {
        throw new Error(
          "Scheduled live not found or you are not authorized to delete it",
        );
      }

      await prisma.liveStream.delete({
        where: {
          id: existingLive.id,
        },
      });

      return true;
    },

 respondLiveInteractionRequest: async (_, { requestId, action }, { user }) => {
  try {
    console.log("respondLiveInteractionRequest");
    // =====================================================
    // 1. Validate authentication
    // =====================================================
    if (!user?.id) {
      throw new Error("Unauthorized");
    }

    // =====================================================
    // 2. Validate request parameters
    // =====================================================
    if (!requestId) {
      throw new Error("Request ID is required");
    }

    if (!["ACCEPT", "REJECT"].includes(action)) {
      throw new Error("Invalid action. Use ACCEPT or REJECT");
    }

    const astrologerId = user.id;

    // =====================================================
    // 3. Process interaction inside transaction
    // =====================================================
    const updatedRequest = await prisma.$transaction(
      async (tx) => {
        // -------------------------------------------------
        // 3.1 Find interaction request
        // -------------------------------------------------
        const request = await tx.liveInteractionRequest.findUnique({
          where: {
            id: requestId,
          },
        });

        if (!request) {
          throw new Error("Interaction request not found");
        }

        // -------------------------------------------------
        // 3.2 Verify astrologer ownership
        // -------------------------------------------------
        if (request.astrologerId !== astrologerId) {
          throw new Error("Access denied");
        }

        // -------------------------------------------------
        // 3.3 Verify request is still pending
        // -------------------------------------------------
        if (request.status !== "PENDING") {
          throw new Error(
            "This interaction request has already been processed"
          );
        }

        // -------------------------------------------------
        // 3.4 Verify live stream is active
        // -------------------------------------------------
        const liveStream = await tx.liveStream.findFirst({
          where: {
            id: request.liveStreamId,
            astrologerId,
            status: "LIVE",
            isDeleted: false,
          },
        });

        if (!liveStream) {
          throw new Error("Live stream is not active");
        }

        // =================================================
        // 4. ACCEPT-specific validations
        // =================================================
        if (action === "ACCEPT") {
          // Validate viewer Agora UID
          if (
            !Number.isInteger(request.agoraUid) ||
            request.agoraUid <= 0
          ) {
            throw new Error(
              "Invalid viewer Agora UID. Please ask the viewer to rejoin the live stream."
            );
          }

          // Check whether another interaction is already accepted
          const existingInteraction =
            await tx.liveInteractionRequest.findFirst({
              where: {
                liveStreamId: request.liveStreamId,
                id: {
                  not: request.id,
                },
                status: "ACCEPTED",
              },
            });

          if (existingInteraction) {
            throw new Error(
              "Another interaction is already active for this live stream."
            );
          }
        }

        // =================================================
        // 5. Prepare update data
        // =================================================
        let updateData = {};

        if (action === "ACCEPT") {
          updateData = {
            status: "ACCEPTED",
            acceptedAt: new Date(),
          };
        } else if (action === "REJECT") {
          updateData = {
            status: "REJECTED",
          };
        }

        // =================================================
        // 6. Update request atomically
        // =================================================
        const result = await tx.liveInteractionRequest.updateMany({
          where: {
            id: requestId,
            astrologerId,
            status: "PENDING",
          },
          data: updateData,
        });

        if (result.count === 0) {
          throw new Error(
            "This interaction request has already been processed"
          );
        }

        // =================================================
        // 7. Fetch updated request
        // =================================================
        const finalRequest = await tx.liveInteractionRequest.findUnique({
          where: {
            id: requestId,
          },
        });

        if (!finalRequest) {
          throw new Error("Unable to retrieve updated interaction");
        }

        return finalRequest;
      },
      {
        isolationLevel: "Serializable",
      }
    );

    // =====================================================
    // 8. Log successful response
    // =====================================================
    console.log("Live interaction response:", {
      requestId: updatedRequest.id,
      astrologerId,
      action,
      status: updatedRequest.status,
      interactionType: updatedRequest.interactionType,
      agoraUid: updatedRequest.agoraUid,
    });

    // =====================================================
    // 9. Return updated request
    // =====================================================
    return updatedRequest;

  } catch (error) {
    console.error("respondLiveInteractionRequest Error:", error);

    throw new Error(
      error.message || "Failed to respond to live interaction request"
    );
  }
},

endLiveInteraction: async (_, { requestId }, { user }) => {
  try {
    console.log("Calling astrologer endLiveInteraction");

    // =====================================================
    // 1. Authentication and validation
    // =====================================================

    if (!user?.id) {
      throw new Error("Unauthorized: Astrologer login required");
    }

    if (!requestId) {
      throw new Error("Interaction request ID is required");
    }

    const astrologerId = user.id;

    console.log("Ending live interaction:", {
      requestId,
      astrologerId,
    });

    // =====================================================
    // 2. Execute everything inside one transaction
    // =====================================================

    const endedInteraction = await prisma.$transaction(
      async (tx) => {

        // -------------------------------------------------
        // 2.1 Find interaction request
        // -------------------------------------------------

        const request = await tx.liveInteractionRequest.findUnique({
          where: {
            id: requestId,
          },
        });

        if (!request) {
          throw new Error("Interaction request not found");
        }

        // -------------------------------------------------
        // 2.2 Verify astrologer ownership
        // -------------------------------------------------

        if (request.astrologerId !== astrologerId) {
          throw new Error("Access denied");
        }

        // -------------------------------------------------
        // 2.3 Verify interaction status
        // -------------------------------------------------

        if (request.status !== "ACCEPTED") {
          throw new Error(
            `Cannot end interaction. Current status: ${request.status}`
          );
        }

        // -------------------------------------------------
        // 2.4 Validate interaction start time
        // -------------------------------------------------

        if (!request.startedAt) {
          throw new Error(
            "Interaction start time not found. Cannot calculate billing."
          );
        }

        const endedAt = new Date();

        // =====================================================
        // 3. Calculate actual call duration
        // =====================================================

        const durationSeconds = Math.max(
          0,
          Math.floor(
            (endedAt.getTime() -
              new Date(request.startedAt).getTime()) / 1000
          )
        );

        const completeMinutes = Math.floor(durationSeconds / 60);

        const remainingSeconds = durationSeconds % 60;

        const billableMinutes =
          completeMinutes + (remainingSeconds >= 30 ? 1 : 0);

        console.log("Interaction duration:", {
          durationSeconds,
          completeMinutes,
          remainingSeconds,
          billableMinutes,
        });

        // =====================================================
        // 4. Determine interaction type
        // =====================================================

        const interactionType = String(
          request.interactionType || ""
        ).toUpperCase();

        if (!["AUDIO", "VIDEO"].includes(interactionType)) {
          throw new Error(
            `Invalid interaction type: ${interactionType}`
          );
        }

        // =====================================================
        // 5. Fetch astrologer pricing
        // =====================================================

        const pricing = await tx.astrologerPricing.findFirst({
          where: {
            astrologerId: request.astrologerId,
            type: interactionType,
            isActive: true,
          },
        });

        if (!pricing) {
          throw new Error(
            `${interactionType} call pricing is not configured`
          );
        }

        const pricePerMinute = Number(
          pricing.offerPrice ?? pricing.price
        );

        const ratePerMin = pricePerMinute;

        if (
          !Number.isFinite(pricePerMinute) ||
          pricePerMinute < 0
        ) {
          throw new Error("Invalid call pricing configuration");
        }

        // =====================================================
        // 6. Calculate total deduction
        // =====================================================

        const totalCoins = Number(
          (billableMinutes * pricePerMinute).toFixed(2)
        );

        const totalDeducted = totalCoins;

        // =====================================================
        // 7. Calculate astrologer and platform earnings
        // =====================================================

        const commissionPercent = Number(
          pricing.commissionPercent ?? 0
        );

        if (
          !Number.isFinite(commissionPercent) ||
          commissionPercent < 0 ||
          commissionPercent > 100
        ) {
          throw new Error("Invalid commission configuration");
        }

        // Preserving the exact calculation from user-side resolver.
        const astrologerEarning = Number(
          (
            (totalDeducted * commissionPercent) / 100
          ).toFixed(2)
        );

        const platformEarning = Number(
          (
            totalDeducted - astrologerEarning
          ).toFixed(2)
        );

        console.log("Interaction billing calculation:", {
          interactionType,
          ratePerMin,
          billableMinutes,
          totalDeducted,
          commissionPercent,
          platformEarning,
          astrologerEarning,
        });

        // =====================================================
        // 8. Deduct coins from user wallet
        // =====================================================

        if (totalDeducted > 0) {

          let userWallet = await tx.userWallet.findUnique({
            where: {
              userId: request.userId,
            },
          });

          if (!userWallet) {
            userWallet = await tx.userWallet.create({
              data: {
                userId: request.userId,
                balanceCoins: 0,
                lockedCoins: 0,
              },
            });
          }

          const balanceCoins = Number(
            userWallet.balanceCoins || 0
          );

          const lockedCoins = Number(
            userWallet.lockedCoins || 0
          );

          const availableBalance = Number(
            (balanceCoins - lockedCoins).toFixed(2)
          );

          if (availableBalance < totalDeducted) {
            throw new Error(
              `Insufficient wallet balance. Required: ${totalDeducted} coins, Available: ${availableBalance} coins`
            );
          }

          // Conditional update protects against concurrent deductions.
          const debitResult = await tx.userWallet.updateMany({
            where: {
              id: userWallet.id,
              balanceCoins: {
                gte: totalDeducted + lockedCoins,
              },
              lockedCoins: lockedCoins,
            },
            data: {
              balanceCoins: {
                decrement: totalDeducted,
              },
            },
          });

          if (debitResult.count === 0) {
            throw new Error(
              "Wallet balance changed. Please try again."
            );
          }

          // -------------------------------------------------
          // 8.1 Fetch updated user wallet
          // -------------------------------------------------

          const updatedUserWallet =
            await tx.userWallet.findUnique({
              where: {
                id: userWallet.id,
              },
            });

          // =====================================================
          // 9. Create user DEBIT transaction
          // =====================================================

          await tx.walletTransaction.create({
            data: {
              userWalletId: userWallet.id,
              type: "DEBIT",
              coins: totalDeducted,
              amount: totalDeducted,
              updatedBalance: updatedUserWallet.balanceCoins,
              description: `${interactionType} live interaction`,
            },
          });

          // =====================================================
          // 10. Credit astrologer wallet
          // =====================================================

          const astrologerWallet =
            await tx.astrologerWallet.upsert({
              where: {
                astrologerId: request.astrologerId,
              },

              create: {
                astrologerId: request.astrologerId,
                balanceCoins: astrologerEarning,
                totalEarned: astrologerEarning,
                totalCommission: platformEarning,
              },

              update: {
                balanceCoins: {
                  increment: astrologerEarning,
                },
                totalEarned: {
                  increment: astrologerEarning,
                },
                totalCommission: {
                  increment: platformEarning,
                },
              },
            });

          // =====================================================
          // 11. Create astrologer CREDIT transaction
          // =====================================================

          if (astrologerEarning > 0) {
            await tx.walletTransaction.create({
              data: {
                astrologerWalletId: astrologerWallet.id,
                type: "CREDIT",
                coins: astrologerEarning,
                amount: astrologerEarning,
                updatedBalance: astrologerWallet.balanceCoins,
                description: `${interactionType} live interaction`,
              },
            });
          }
        }

        // =====================================================
        // 12. Mark interaction ENDED and save billing details
        // =====================================================

        // This conditional update prevents duplicate billing.
        // If another request has already ended this interaction,
        // the transaction will fail and all wallet changes roll back.

        const endedResult =
          await tx.liveInteractionRequest.updateMany({
            where: {
              id: requestId,
              astrologerId,
              status: "ACCEPTED",
            },

            data: {
              status: "ENDED",

              endedAt,

              // Actual call duration
              durationSeconds,

              // Number of billable minutes
              billableMinutes,

              // Total coins deducted from user
              chargedCoins: totalDeducted,

              // Historical billing rate
              ratePerMin,

              // Platform earnings
              dhwaniEarned: platformEarning,

              // Astrologer earnings
              astrologerEarned: astrologerEarning,
            },
          });

        if (endedResult.count === 0) {
          throw new Error(
            "Interaction has already been ended or processed"
          );
        }

        // =====================================================
        // 13. Fetch updated interaction
        // =====================================================

        const updatedInteraction =
          await tx.liveInteractionRequest.findUnique({
            where: {
              id: requestId,
            },
          });

        if (!updatedInteraction) {
          throw new Error(
            "Unable to retrieve ended interaction"
          );
        }

        console.log("Live interaction billing completed:", {
          requestId,
          astrologerId,
          userId: request.userId,
          interactionType,
          durationSeconds,
          billableMinutes,
          ratePerMin,
          chargedCoins: totalDeducted,
          dhwaniEarned: platformEarning,
          astrologerEarned: astrologerEarning,
          status: updatedInteraction.status,
        });

        return updatedInteraction;

      },
      {
        isolationLevel: "Serializable",
      }
    );

    // =====================================================
    // 14. Successful response
    // =====================================================

    console.log("Live interaction ended successfully:", {
      requestId: endedInteraction.id,
      astrologerId,
      userId: endedInteraction.userId,
      interactionType: endedInteraction.interactionType,
      status: endedInteraction.status,
      endedAt: endedInteraction.endedAt,
      chargedCoins: endedInteraction.chargedCoins,
    });

    return endedInteraction;

  } catch (error) {
    console.error("endLiveInteraction failed:", error);

    throw new Error(
      error.message || "Unable to end interaction"
    );
  }
},
  },
};
