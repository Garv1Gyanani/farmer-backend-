const User = require('../models/User');
const FarmerProfile = require('../models/FarmerProfile');
const AgentProfile = require('../models/AgentProfile');
const ProviderProfile = require('../models/ProviderProfile');
const { hasLinkedBankAccount } = require('../services/dispatchMatcher');
const Booking = require('../models/Booking');
const PayoutRequest = require('../models/PayoutRequest');
const Transaction = require('../models/Transaction');
const CommissionRecord = require('../models/CommissionRecord');
const Service = require('../models/Service');
const Category = require('../models/Category');
const AuditLog = require('../models/AuditLog');
const Wallet = require('../models/Wallet');
const Notification = require('../models/Notification');
const SoilReport = require('../models/SoilReport');
const SystemSetting = require('../models/SystemSetting');
const {
  getKeyId,
  getKeySecret,
  getWebhookSecret,
  setDynamicConfig,
} = require('../services/razorpayService');
const { emitToUser, emitToRole, broadcastEvent } = require('../socket/socketHandler');
const { normalizePhone, getPhoneVariants } = require('../utils/phoneHelper');
const { sendNotificationToUser } = require('../services/fcmService');
const { STATUS, transitionBooking } = require('../services/bookingStateMachine');
const { EVENTS, notifyUser, broadcastBookingUpdate } = require('../services/notificationService');
const { refundBooking } = require('../services/bookingSettlement');

// 1. Dashboard KPI Overview
const getDashboardKpis = async (req, res, next) => {
  try {
    const totalFarmers = await User.countDocuments({ role: 'farmer' });
    const totalAgents = await User.countDocuments({ role: 'agent' });
    const totalProviders = await User.countDocuments({ role: 'provider' });
    const activeUsers = await User.countDocuments({ status: 'active' });

    // Pending verifications
    const pendingFarmerKyc = await FarmerProfile.countDocuments({ kycStatus: 'pending' });
    const pendingAgentKyc = await AgentProfile.countDocuments({ kycStatus: 'pending' });
    const pendingProviderKyc = await ProviderProfile.countDocuments({ kycStatus: 'pending' });
    const totalPendingVerifications = pendingFarmerKyc + pendingAgentKyc + pendingProviderKyc;

    // Active field operations
    const activeBookings = await Booking.countDocuments({
      status: { $in: ['pending_broadcast', 'assigned', 'in_progress', 'completion_pending'] },
    });
    const completedBookings = await Booking.countDocuments({ status: 'completed' });
    const totalBookings = await Booking.countDocuments();

    // Financial Metrics
    const bookingsData = await Booking.aggregate([
      { $match: { status: 'completed' } },
      {
        $group: {
          _id: null,
          totalGmv: { $sum: '$pricing.totalAmount' },
          totalPlatformRevenue: { $sum: '$pricing.platformFee' },
          totalAgentCommissions: { $sum: '$pricing.agentCommissionAmount' },
          totalProviderPayouts: { $sum: '$pricing.providerPayoutAmount' },
        },
      },
    ]);

    const financials = bookingsData[0] || {
      totalGmv: 0,
      totalPlatformRevenue: 0,
      totalAgentCommissions: 0,
      totalProviderPayouts: 0,
    };

    // Pending payouts
    const pendingPayoutsCount = await PayoutRequest.countDocuments({ status: 'pending' });

    // Online providers right now
    const onlineProviders = await ProviderProfile.countDocuments({ isOnline: true });

    // Recent activities (audit + bookings)
    const recentBookings = await Booking.find()
      .populate('farmerId', 'name phone')
      .populate('providerId', 'name phone')
      .populate('serviceId', 'title')
      .sort({ createdAt: -1 })
      .limit(6);

    const recentAuditLogs = await AuditLog.find().sort({ createdAt: -1 }).limit(6);

    // Service statistics by category
    const services = await Service.find().populate('category', 'name slug');
    const categoryStatsMap = {};
    services.forEach((s) => {
      const catName = s.category?.name || 'General Agri';
      if (!categoryStatsMap[catName]) categoryStatsMap[catName] = { count: 0, avgPrice: 0, totalPrice: 0 };
      categoryStatsMap[catName].count += 1;
      categoryStatsMap[catName].totalPrice += s.basePrice || 0;
    });
    const serviceStatistics = Object.entries(categoryStatsMap).map(([name, stat]) => ({
      categoryName: name,
      machineryCount: stat.count,
      avgPrice: Math.round(stat.totalPrice / (stat.count || 1)),
    }));

    // Transactions metrics
    const totalTransactions = await Transaction.countDocuments();
    const transactionAggregate = await Transaction.aggregate([
      { $group: { _id: null, totalVolume: { $sum: '$amount' } } },
    ]);
    const totalTransactionVolume = transactionAggregate[0]?.totalVolume || 0;

    // Monthly charts data - strictly real data
    const monthlyCharts = [];

    const bookingCfgDoc = await SystemSetting.findOne({ key: 'booking_config' }).lean();
    const activeProvCommPct = Number.isFinite(Number(bookingCfgDoc?.value?.providerCommissionPercent))
      ? Math.min(100, Math.max(0, Number(bookingCfgDoc.value.providerCommissionPercent)))
      : 15;
    const activeAgentCommPct = Number.isFinite(Number(bookingCfgDoc?.value?.agentCommissionPercent))
      ? Math.min(activeProvCommPct, Math.max(0, Number(bookingCfgDoc.value.agentCommissionPercent)))
      : Math.min(activeProvCommPct, 10);
    const derivedPlatformMargin = Math.max(
      0,
      (financials.totalGmv || 0) - (financials.totalProviderPayouts || 0) - (financials.totalAgentCommissions || 0)
    );

    res.status(200).json({
      success: true,
      kpis: {
        users: {
          totalFarmers,
          totalAgents,
          totalProviders,
          totalUsers: totalFarmers + totalAgents + totalProviders,
          activeUsers,
          onlineProviders,
        },
        operations: {
          activeBookings,
          completedBookings,
          totalBookings,
          pendingVerifications: totalPendingVerifications,
          pendingPayouts: pendingPayoutsCount,
        },
        financials: {
          grossMerchandiseValue: financials.totalGmv,
          platformRevenue: Math.max(financials.totalPlatformRevenue || 0, derivedPlatformMargin),
          agentCommissions: financials.totalAgentCommissions,
          providerPayouts: financials.totalProviderPayouts,
          providerCommissionPercent: activeProvCommPct,
          providerPayoutPercent: Math.max(0, 100 - activeProvCommPct),
          agentCommissionPercent: activeAgentCommPct,
        },
        transactions: {
          totalCount: totalTransactions,
          totalVolume: totalTransactionVolume,
        },
        serviceStatistics,
        charts: monthlyCharts,
      },
      recentBookings,
      recentAuditLogs,
    });
  } catch (error) {
    next(error);
  }
};

// 2. Verification Queue: Get all pending items
const getVerificationQueue = async (req, res, next) => {
  try {
    const { role = 'all' } = req.query;

    let farmers = [];
    let agents = [];
    let providers = [];

    if (role === 'all' || role === 'farmer') {
      const farmerProfiles = await FarmerProfile.find({ kycStatus: { $in: ['pending', 'action_needed'] } })
        .populate('userId', 'name phone email status createdAt')
        .populate('referredByAgentId', 'name phone email');
      farmers = farmerProfiles.filter((f) => f.userId);
    }

    if (role === 'all' || role === 'agent') {
      const agentProfiles = await AgentProfile.find({ kycStatus: { $in: ['pending', 'action_needed'] } }).populate(
        'userId',
        'name phone email status createdAt'
      );
      agents = agentProfiles.filter((a) => a.userId);
    }

    if (role === 'all' || role === 'provider') {
      const providerProfiles = await ProviderProfile.find({
        kycStatus: { $in: ['pending', 'action_needed'] },
      }).populate('userId', 'name phone email status createdAt');
      providers = providerProfiles.filter((p) => p.userId);
    }

    res.status(200).json({
      success: true,
      counts: {
        farmers: farmers.length,
        agents: agents.length,
        providers: providers.length,
        total: farmers.length + agents.length + providers.length,
      },
      queue: {
        farmers,
        agents,
        providers,
      },
    });
  } catch (error) {
    next(error);
  }
};

// 3. Review & Update User Verification (Approve, Reject, Request Info)
const processVerification = async (req, res, next) => {
  try {
    const { userRole, targetId } = req.params; // targetId can be profileId or userId
    const { action, reason, remarks } = req.body; // action: 'approve' | 'reject' | 'action_needed'

    if (!['approve', 'reject', 'action_needed'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid action. Must be "approve", "reject", or "action_needed".',
      });
    }

    let user = null;
    let targetProfile = null;

    if (userRole === 'farmer') {
      targetProfile = await FarmerProfile.findOne({
        $or: [{ _id: targetId.match(/^[0-9a-fA-F]{24}$/) ? targetId : null }, { userId: targetId }],
      });
      if (targetProfile) user = await User.findById(targetProfile.userId);
    } else if (userRole === 'agent') {
      targetProfile = await AgentProfile.findOne({
        $or: [{ _id: targetId.match(/^[0-9a-fA-F]{24}$/) ? targetId : null }, { userId: targetId }],
      });
      if (targetProfile) user = await User.findById(targetProfile.userId);
    } else if (userRole === 'provider') {
      targetProfile = await ProviderProfile.findOne({
        $or: [{ _id: targetId.match(/^[0-9a-fA-F]{24}$/) ? targetId : null }, { userId: targetId }],
      });
      if (targetProfile) user = await User.findById(targetProfile.userId);
    }

    if (!targetProfile || !user) {
      return res.status(404).json({ success: false, message: 'User profile not found.' });
    }

    if (action === 'approve') {
      if (userRole === 'provider' && !hasLinkedBankAccount(targetProfile)) {
        return res.status(400).json({
          success: false,
          code: 'BANK_ACCOUNT_REQUIRED',
          message:
            'Cannot approve service provider: Settlement bank account is not linked yet. Ask the provider to link their Bank Account Number and IFSC first (or use "Request Info").',
        });
      }

      targetProfile.kycStatus = 'approved';
      targetProfile.kycVerifiedAt = new Date();
      targetProfile.kycRejectionReason = '';
      user.status = 'active';

      if (userRole === 'provider' && targetProfile.bankDetails) {
        targetProfile.bankDetails.isVerified = true;
      }

      // Mark all documents approved
      if (targetProfile.kycDocuments) {
        targetProfile.kycDocuments.forEach((doc) => {
          doc.status = 'approved';
          doc.verifiedAt = new Date();
        });
      }
    } else if (action === 'reject') {
      targetProfile.kycStatus = 'rejected';
      targetProfile.kycRejectionReason = reason || 'Documentation failed verification criteria.';
      user.status = 'rejected';
    } else if (action === 'action_needed') {
      targetProfile.kycStatus = 'action_needed';
      targetProfile.kycRejectionReason = reason || remarks || 'Additional documentation requested by reviewer.';
      user.status = 'action_needed';
    }

    await targetProfile.save();
    await user.save();

    // Log admin audit action
    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: `KYC_${action.toUpperCase()}`,
      targetType: userRole,
      targetId: user._id,
      details: { action, reason, remarks },
      ipAddress: req.ip || '',
    });

    // Notify user via Socket.IO & notification record & FCM push
    const notifTitle =
      action === 'approve'
        ? 'Account Verified & Activated!'
        : action === 'reject'
          ? 'Verification Unsuccessful'
          : 'Action Required on Verification';

    const notifBody =
      action === 'approve'
        ? 'Congratulations! Your ProFarmer account is verified & activated. You can now log in and book farm services.'
        : `Verification notice: ${targetProfile.kycRejectionReason}`;

    // Send push notification to user
    try {
      await sendNotificationToUser({
        userId: user._id,
        title: notifTitle,
        body: notifBody,
        type: 'kyc_status',
        data: { status: user.status, kycStatus: targetProfile.kycStatus },
      });
    } catch (fcmErr) {
      console.error('[FCM] Error notifying user of KYC change:', fcmErr.message);
    }

    emitToUser(user._id, 'kyc_status_updated', {
      kycStatus: targetProfile.kycStatus,
      message: notifBody,
    });

    // If this was a referred farmer and is approved, notify the referring agent!
    if (userRole === 'farmer' && targetProfile.referredByAgentId && action === 'approve') {
      try {
        await sendNotificationToUser({
          userId: targetProfile.referredByAgentId,
          title: '✅ Farmer Referral Approved!',
          body: `Great news! ${user.name} has been verified and approved by admin. You will earn commissions on their bookings!`,
          type: 'system_alert',
          data: { type: 'referral_approved', farmerId: user._id.toString() },
        });
      } catch (agentFcmErr) {
        console.error('[FCM] Error notifying agent of farmer approval:', agentFcmErr.message);
      }
    }

    res.status(200).json({
      success: true,
      message: `KYC verification marked as ${action.toUpperCase()}`,
      user: {
        _id: user._id,
        name: user.name,
        phone: user.phone,
        status: user.status,
      },
      profile: targetProfile,
    });
  } catch (error) {
    next(error);
  }
};

// 4. Farmer Management Table
const getFarmersList = async (req, res, next) => {
  try {
    const { search, status, district, page = 1, limit = 20 } = req.query;

    let query = {};
    if (status && status !== 'all') {
      query.status = status;
    }

    if (search) {
      query.$or = [{ name: new RegExp(search, 'i') }, { phone: new RegExp(search, 'i') }];
    }

    const total = await User.countDocuments({ role: 'farmer', ...query });
    const users = await User.find({ role: 'farmer', ...query })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));

    // Get profiles and wallets for these users
    const userIds = users.map((u) => u._id);
    const profiles = await FarmerProfile.find({ userId: { $in: userIds } }).populate('referredByAgentId', 'name phone');
    const wallets = await Wallet.find({ userId: { $in: userIds } });
    const allFarmerBookings = await Booking.find({ farmerId: { $in: userIds } });

    const profileMap = new Map();
    profiles.forEach((p) => profileMap.set(p.userId.toString(), p));

    const walletMap = new Map();
    wallets.forEach((w) => walletMap.set(w.userId.toString(), w));

    const bookingStatsMap = new Map();
    allFarmerBookings.forEach((b) => {
      const fId = b.farmerId.toString();
      const current = bookingStatsMap.get(fId) || { count: 0, spent: 0 };
      current.count += 1;
      current.spent += b.pricing?.totalAmount || 0;
      bookingStatsMap.set(fId, current);
    });

    const farmers = users.map((u) => {
      const p = profileMap.get(u._id.toString());
      const w = walletMap.get(u._id.toString());
      const bStats = bookingStatsMap.get(u._id.toString()) || { count: 0, spent: 0 };

      return {
        _id: u._id,
        name: u.name,
        phone: u.phone,
        email: u.email,
        status: u.status,
        avatarUrl: u.avatarUrl,
        createdAt: u.createdAt,
        farmName: p ? p.farmName : 'N/A',
        totalLandSize: p ? p.totalLandSize : 0,
        landUnit: p ? p.landUnit : 'acres',
        village: p ? p.village : '',
        tehsilBlock: p ? p.tehsilBlock : '',
        district: p ? p.district : '',
        kycStatus: p ? p.kycStatus : 'pending',
        kycDocuments: p ? p.kycDocuments : [],
        referredBy: p && p.referredByAgentId ? p.referredByAgentId.name : null,
        referredByAgentId: p && p.referredByAgentId ? p.referredByAgentId._id : null,
        totalBookingsCount: Math.max(p?.totalBookingsCount || 0, bStats.count),
        totalSpent: Math.max(p?.totalSpent || 0, bStats.spent),
        walletBalance: w ? w.balance : 0,
        parcels: p ? p.parcels : [],
      };
    });

    res.status(200).json({
      success: true,
      total,
      page: Number(page),
      farmers,
    });
  } catch (error) {
    next(error);
  }
};

// 5. Agent Management Table
const getAgentsList = async (req, res, next) => {
  try {
    const { search, status } = req.query;

    let query = { role: 'agent' };
    if (status && status !== 'all') {
      query.status = status;
    }
    if (search) {
      query.$or = [{ name: new RegExp(search, 'i') }, { phone: new RegExp(search, 'i') }];
    }

    const users = await User.find(query).sort({ createdAt: -1 });
    const userIds = users.map((u) => u._id);

    const profiles = await AgentProfile.find({ userId: { $in: userIds } });
    const wallets = await Wallet.find({ userId: { $in: userIds } });

    const profileMap = new Map();
    profiles.forEach((p) => profileMap.set(p.userId.toString(), p));

    const walletMap = new Map();
    wallets.forEach((w) => walletMap.set(w.userId.toString(), w));

    const agents = users.map((u) => {
      const p = profileMap.get(u._id.toString());
      const w = walletMap.get(u._id.toString());

      return {
        _id: u._id,
        name: u.name,
        phone: u.phone,
        email: u.email,
        status: u.status,
        agentCode: p ? p.agentCode : 'N/A',
        kycStatus: p ? p.kycStatus : 'pending',
        coverageClusters: p ? p.coverageClusters : [],
        totalReferredFarmers: p ? p.totalReferredFarmers : 0,
        activeFarmersCount: p ? p.activeFarmersCount : 0,
        availableCommission: w ? w.balance : 0,
        pendingCommission: w ? w.pendingBalance : 0,
        vestedCommission: w ? w.vestedBalance : 0,
        totalEarned: w ? w.totalEarned : 0,
        bankDetails: p ? p.bankDetails : {},
        createdAt: u.createdAt,
      };
    });

    res.status(200).json({
      success: true,
      count: agents.length,
      agents,
    });
  } catch (error) {
    next(error);
  }
};

// 6. Service Provider Management Table
const getProvidersList = async (req, res, next) => {
  try {
    const { search, status, isOnline } = req.query;

    let userQuery = { role: 'provider' };
    if (status && status !== 'all') {
      userQuery.status = status;
    }
    if (search) {
      userQuery.$or = [{ name: new RegExp(search, 'i') }, { phone: new RegExp(search, 'i') }];
    }

    const users = await User.find(userQuery).sort({ createdAt: -1 });
    const userIds = users.map((u) => u._id);

    let profileQuery = { userId: { $in: userIds } };
    if (isOnline !== undefined) {
      profileQuery.isOnline = isOnline === 'true';
    }

    const profiles = await ProviderProfile.find(profileQuery);
    const wallets = await Wallet.find({ userId: { $in: userIds } });

    const profileMap = new Map();
    profiles.forEach((p) => profileMap.set(p.userId.toString(), p));

    const walletMap = new Map();
    wallets.forEach((w) => walletMap.set(w.userId.toString(), w));

    const providers = users
      .filter((u) => profileMap.has(u._id.toString()))
      .map((u) => {
        const p = profileMap.get(u._id.toString());
        const w = walletMap.get(u._id.toString());

        return {
          _id: u._id,
          name: u.name,
          phone: u.phone,
          email: u.email,
          status: u.status,
          contractorId: p.contractorId,
          enterpriseName: p.enterpriseName,
          primaryCategory: p.primaryCategory,
          serviceCategories:
            Array.isArray(p.serviceCategories) && p.serviceCategories.length > 0
              ? p.serviceCategories
              : p.primaryCategory
              ? [p.primaryCategory]
              : [],
          serviceTags: p.serviceTags,
          isOnline: p.isOnline,
          coverageRadiusKm: p.coverageRadiusKm,
          machineryFleet: p.machineryFleet,
          metrics: p.metrics,
          earnings: p.earnings,
          availableBalance: w ? w.balance : 0,
          kycStatus: p.kycStatus,
          kycDocuments: p.kycDocuments,
          bankDetails: p.bankDetails,
          createdAt: u.createdAt,
        };
      });

    res.status(200).json({
      success: true,
      count: providers.length,
      providers,
    });
  } catch (error) {
    next(error);
  }
};

// 7. Toggle User Status (Active / Suspended)
const toggleUserStatus = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const { status, reason } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const targetStatus = status === 'approved' ? 'active' : status;

    if (targetStatus === 'active' && user.role === 'provider') {
      const provProfile = await ProviderProfile.findOne({ userId: user._id });
      if (!hasLinkedBankAccount(provProfile)) {
        return res.status(400).json({
          success: false,
          code: 'BANK_ACCOUNT_REQUIRED',
          message:
            'Cannot activate or approve service provider without a linked settlement bank account (Account Number & IFSC).',
        });
      }
    }

    user.status = targetStatus;
    await user.save();

    if (targetStatus === 'active') {
      if (user.role === 'farmer') {
        await FarmerProfile.updateOne({ userId: user._id }, { kycStatus: 'approved', kycVerifiedAt: new Date() });
      } else if (user.role === 'agent') {
        await AgentProfile.updateOne({ userId: user._id }, { kycStatus: 'approved', kycVerifiedAt: new Date() });
      } else if (user.role === 'provider') {
        await ProviderProfile.updateOne(
          { userId: user._id },
          { kycStatus: 'approved', kycVerifiedAt: new Date(), 'bankDetails.isVerified': true }
        );
      }
    } else if (user.role === 'provider') {
      await ProviderProfile.updateOne({ userId: user._id }, { isOnline: false });
    }

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: targetStatus === 'suspended' ? 'USER_SUSPENDED' : 'USER_ACTIVATED',
      targetType: user.role,
      targetId: user._id,
      details: { status: targetStatus, reason },
    });

    res.status(200).json({
      success: true,
      message: `User status changed to ${targetStatus}`,
      user,
    });
  } catch (error) {
    next(error);
  }
};

// 8. Bookings & Operations Management
const getAllBookings = async (req, res, next) => {
  try {
    const { status, search, page = 1, limit = 20 } = req.query;

    let query = {};
    if (status && status !== 'all') {
      query.status = status;
    }
    if (search) {
      query.$or = [{ bookingNumber: new RegExp(search, 'i') }, { 'parcelDetails.village': new RegExp(search, 'i') }];
    }

    const total = await Booking.countDocuments(query);
    const bookings = await Booking.find(query)
      .populate('farmerId', 'name phone email role village tehsil district')
      .populate('providerId', 'name phone email role businessName')
      .populate('agentId', 'name phone email role')
      .populate('serviceId', 'title machineryType description pricingModel category')
      .populate('dispute.previousProviderId', 'name phone')
      .populate('dispute.replacementProviderId', 'name phone')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));

    res.status(200).json({
      success: true,
      total,
      page: Number(page),
      bookings,
    });
  } catch (error) {
    next(error);
  }
};

// 8b. Assign or Reassign a Service Provider to a Booking (Admin Manual Dispatch)
const assignBookingProvider = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { providerId } = req.body;

    if (!providerId) {
      return res.status(400).json({ success: false, message: 'Provider ID is required.' });
    }

    const providerUser = await User.findOne({ _id: providerId, role: 'provider' });
    if (!providerUser) {
      return res.status(404).json({ success: false, message: 'Service provider not found.' });
    }

    const providerProfile = await ProviderProfile.findOne({ userId: providerUser._id });
    if (!hasLinkedBankAccount(providerProfile)) {
      return res.status(400).json({
        success: false,
        code: 'BANK_ACCOUNT_REQUIRED',
        message: `Cannot assign booking to ${providerUser.name}: Settlement bank account is not linked.`,
      });
    }
    if (providerProfile.kycStatus !== 'approved' || providerUser.status !== 'active') {
      return res.status(400).json({
        success: false,
        code: 'PROVIDER_NOT_APPROVED',
        message: `Cannot assign booking to ${providerUser.name}: Provider account is not approved/active.`,
      });
    }

    const existing = await Booking.findById(id).populate('serviceId', 'title machineryType');
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const hasOpenDispute = existing.dispute?.status === 'open';
    if (![STATUS.PENDING, STATUS.ACCEPTED].includes(existing.status) && !hasOpenDispute) {
      return res.status(400).json({
        success: false,
        message: `Cannot assign provider when booking status is "${existing.status}".`,
      });
    }

    let updatedBooking;
    if (existing.status === STATUS.PENDING) {
      updatedBooking = await transitionBooking({
        bookingId: id,
        to: STATUS.ACCEPTED,
        actor: req.user,
        note: `Admin assigned booking to service provider ${providerUser.name}`,
        from: [STATUS.PENDING],
        set: {
          providerId: providerUser._id,
          acceptedBy: providerUser._id,
          acceptedAt: new Date(),
        },
      });
    } else {
      existing.providerId = providerUser._id;
      existing.acceptedBy = providerUser._id;
      existing.acceptedAt = new Date();
      existing.timeline.push({
        status: existing.status,
        note: `Admin reassigned booking to service provider ${providerUser.name}`,
        updatedBy: req.user._id,
        timestamp: new Date(),
      });
      await existing.save();
      updatedBooking = existing;
    }

    await updatedBooking.populate('farmerId', 'name phone email role village tehsil district');
    await updatedBooking.populate('providerId', 'name phone email role businessName');
    await updatedBooking.populate('serviceId', 'title machineryType description pricingModel category');

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email || '',
      action: 'ASSIGN_BOOKING_PROVIDER',
      targetId: updatedBooking._id,
      targetType: 'booking',
      details: {
        bookingNumber: updatedBooking.bookingNumber,
        providerId: providerUser._id,
        providerName: providerUser.name,
      },
    });

    const serviceTitle = updatedBooking.serviceId?.title || 'Agri Service';
    const village = updatedBooking.parcelDetails?.village || 'farm location';

    // Notify assigned Service Provider (persisted in-app notification + Socket.IO + FCM Push)
    await notifyUser({
      userId: providerUser._id,
      bookingId: updatedBooking._id,
      eventType: EVENTS.DISPATCH_RECEIVED,
      title: '🚜 New Job Assigned by Admin!',
      message: `Booking #${updatedBooking.bookingNumber} (${serviceTitle}) in ${village} has been assigned to you. Open Ongoing Jobs to prepare dispatch.`,
      data: {
        type: 'admin_assigned_job',
        bookingId: String(updatedBooking._id),
        bookingNumber: updatedBooking.bookingNumber,
      },
    });

    // Notify Farmer with assigned provider & Start OTP
    const otpNotice = updatedBooking.startOtp ? ` Your Job Start Code is ${updatedBooking.startOtp}.` : '';
    await notifyUser({
      userId: updatedBooking.farmerId?._id || updatedBooking.farmerId,
      bookingId: updatedBooking._id,
      eventType: EVENTS.BOOKING_ACCEPTED,
      title: '🚜 Service Provider Assigned!',
      message: `${providerUser.name} has been assigned to your booking #${updatedBooking.bookingNumber} (${serviceTitle}).${otpNotice}`,
      data: {
        type: 'booking_accepted',
        bookingId: String(updatedBooking._id),
        bookingNumber: updatedBooking.bookingNumber,
        startOtp: updatedBooking.startOtp || '',
      },
    });

    broadcastBookingUpdate(updatedBooking, { assignedByAdmin: true });

    res.status(200).json({
      success: true,
      message: `Booking assigned to ${providerUser.name} and notifications sent.`,
      booking: updatedBooking,
    });
  } catch (error) {
    next(error);
  }
};

// 8c. Review & Resolve Machinery Breakdown Dispute / Assign Alternative Provider
const resolveBookingDispute = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { action = 'reassign', providerId, alternativeServiceCharge, adminNotes = '' } = req.body;

    const booking = await Booking.findById(id)
      .select('+startOtp +completionOtp')
      .populate('serviceId', 'title machineryType description pricingModel category');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    if (!booking.dispute || booking.dispute.status === 'none') {
      return res.status(400).json({ success: false, message: 'No dispute exists on this booking.' });
    }

    const serviceTitle = booking.serviceId?.title || 'Agri Service';
    const village = booking.parcelDetails?.village || 'farm location';

    if (action === 'reassign') {
      if (!providerId) {
        return res.status(400).json({
          success: false,
          message: 'Please select an alternative service provider to assign.',
        });
      }

      const replacementUser = await User.findOne({ _id: providerId, role: 'provider' });
      if (!replacementUser) {
        return res.status(404).json({ success: false, message: 'Selected replacement provider not found.' });
      }

      const replacementProfile = await ProviderProfile.findOne({ userId: replacementUser._id });
      if (!hasLinkedBankAccount(replacementProfile)) {
        return res.status(400).json({
          success: false,
          code: 'BANK_ACCOUNT_REQUIRED',
          message: `Cannot assign replacement provider ${replacementUser.name}: Settlement bank account is not linked.`,
        });
      }
      if (replacementProfile.kycStatus !== 'approved' || replacementUser.status !== 'active') {
        return res.status(400).json({
          success: false,
          code: 'PROVIDER_NOT_APPROVED',
          message: `Cannot assign replacement provider ${replacementUser.name}: Provider account is not approved/active.`,
        });
      }

      const oldProviderId = booking.providerId ? String(booking.providerId) : null;
      if (oldProviderId && oldProviderId === String(replacementUser._id)) {
        return res.status(400).json({
          success: false,
          message: 'Please choose a different service provider than the broken-down provider.',
        });
      }

      const setting = await SystemSetting.findOne({ key: 'booking_config' }).lean();
      const defaultAltCharge = Math.max(0, Number(setting?.value?.alternativeServiceCharge ?? 0) || 0);
      const appliedCharge =
        alternativeServiceCharge !== undefined && alternativeServiceCharge !== null && alternativeServiceCharge !== ''
          ? Math.max(0, Number(alternativeServiceCharge) || 0)
          : defaultAltCharge;

      const prevAltCharge = Number(booking.pricing?.alternativeServiceCharge || 0);
      const chargeDelta = appliedCharge - prevAltCharge;

      const freshStartOtp = String(Math.floor(1000 + Math.random() * 9000));

      if (oldProviderId) {
        booking.rejections = booking.rejections || [];
        booking.rejections.push({
          providerId: booking.providerId,
          reason: 'Machinery breakdown during service — reassigned by Admin',
          rejectedAt: new Date(),
        });
      }

      booking.pricing.alternativeServiceCharge = appliedCharge;
      booking.pricing.totalAmount = Math.max(0, (booking.pricing?.totalAmount || 0) + chargeDelta);

      booking.providerId = replacementUser._id;
      booking.acceptedBy = replacementUser._id;
      booking.acceptedAt = new Date();
      booking.status = STATUS.ACCEPTED;
      booking.startOtp = freshStartOtp;
      booking.completionOtp = null;
      booking.completionOtpAttempts = 0;
      booking.startedAt = null;
      booking.completionRequestedAt = null;

      booking.dispute.status = 'reassigned';
      booking.dispute.previousProviderId = oldProviderId || booking.dispute.previousProviderId || null;
      booking.dispute.replacementProviderId = replacementUser._id;
      booking.dispute.appliedAlternativeCharge = appliedCharge;
      booking.dispute.resolvedAt = new Date();
      booking.dispute.resolvedBy = req.user._id;
      booking.dispute.adminNotes = String(adminNotes || '').trim();

      const feeText = appliedCharge > 0 ? ` (Alternative dispatch fee: ₹${appliedCharge})` : ' (Free alternative dispatch: ₹0)';
      booking.timeline.push({
        status: STATUS.ACCEPTED,
        note: `Admin reviewed breakdown dispute and assigned replacement provider ${replacementUser.name}.${feeText}`,
        updatedBy: req.user._id,
        actorRole: 'admin',
        timestamp: new Date(),
      });

      await booking.save();

      await booking.populate('farmerId', 'name phone email role village tehsil district');
      await booking.populate('providerId', 'name phone email role businessName');
      await booking.populate('dispute.previousProviderId', 'name phone');
      await booking.populate('dispute.replacementProviderId', 'name phone');

      await AuditLog.create({
        adminId: req.user._id,
        adminEmail: req.user.email || '',
        action: 'REASSIGN_DISPUTED_BOOKING',
        targetId: booking._id,
        targetType: 'booking',
        details: {
          bookingNumber: booking.bookingNumber,
          previousProviderId: oldProviderId,
          replacementProviderId: replacementUser._id,
          replacementProviderName: replacementUser.name,
          appliedAlternativeCharge: appliedCharge,
          adminNotes: booking.dispute.adminNotes,
        },
      });

      if (oldProviderId) {
        await notifyUser({
          userId: oldProviderId,
          bookingId: booking._id,
          eventType: EVENTS.SYSTEM_ALERT || 'system_alert',
          title: `🔄 Job Reassigned (#${booking.bookingNumber})`,
          message: `Following the machinery breakdown dispute on ${serviceTitle}, Admin reassigned this booking to another fleet.`,
          data: {
            type: 'booking_reassigned_away',
            bookingId: String(booking._id),
            bookingNumber: booking.bookingNumber,
          },
        });
      }

      await notifyUser({
        userId: replacementUser._id,
        bookingId: booking._id,
        eventType: EVENTS.DISPATCH_RECEIVED,
        title: '🚜 Replacement Service Assigned by Admin!',
        message: `Booking #${booking.bookingNumber} (${serviceTitle}) in ${village} has been assigned to you as replacement fleet. Open Ongoing Jobs to dispatch.`,
        data: {
          type: 'admin_assigned_job',
          bookingId: String(booking._id),
          bookingNumber: booking.bookingNumber,
        },
      });

      const farmerId = booking.farmerId?._id || booking.farmerId;
      await notifyUser({
        userId: farmerId,
        bookingId: booking._id,
        eventType: EVENTS.BOOKING_ACCEPTED,
        title: '🚜 Alternative Service Provider Assigned!',
        message: `${replacementUser.name} has been assigned to replace the broken-down machine for #${booking.bookingNumber}. New Start OTP: ${freshStartOtp}.${feeText}`,
        data: {
          type: 'dispute_reassigned',
          bookingId: String(booking._id),
          bookingNumber: booking.bookingNumber,
          startOtp: freshStartOtp,
          alternativeServiceCharge: String(appliedCharge),
        },
      });

      broadcastBookingUpdate(booking, { disputeStatus: 'reassigned', startOtp: freshStartOtp });
      emitToRole('admin', 'booking_dispute_updated', {
        bookingId: String(booking._id),
        disputeStatus: 'reassigned',
      });

      return res.status(200).json({
        success: true,
        message: `Replacement provider ${replacementUser.name} assigned (Alt charge: ₹${appliedCharge}).`,
        booking,
      });
    }

    if (action === 'cancel_booking') {
      booking.status = STATUS.CANCELLED;
      booking.cancellationReason =
        adminNotes.trim() || 'Cancelled by Admin due to machinery breakdown with no available replacement.';
      booking.dispute.status = 'resolved';
      booking.dispute.resolvedAt = new Date();
      booking.dispute.resolvedBy = req.user._id;
      booking.dispute.adminNotes = String(adminNotes || '').trim();
      booking.timeline.push({
        status: STATUS.CANCELLED,
        note: `Admin cancelled booking while resolving breakdown dispute: ${booking.cancellationReason}`,
        updatedBy: req.user._id,
        actorRole: 'admin',
        timestamp: new Date(),
      });
      await booking.save();
      const refundResult = await refundBooking(booking._id);
      if (refundResult?.status) {
        booking.payment.status = refundResult.status;
      }

      await booking.populate('farmerId', 'name phone email role village tehsil district');
      await booking.populate('providerId', 'name phone email role businessName');

      await notifyUser({
        userId: booking.farmerId?._id || booking.farmerId,
        bookingId: booking._id,
        eventType: EVENTS.BOOKING_CANCELLED || 'booking_cancelled',
        title: `Booking #${booking.bookingNumber} Cancelled & Refunded`,
        message: booking.cancellationReason,
        data: { type: 'booking_cancelled', bookingId: String(booking._id) },
      });

      broadcastBookingUpdate(booking, { disputeStatus: 'resolved' });
      return res.status(200).json({
        success: true,
        message: 'Dispute resolved by cancelling and refunding booking.',
        booking,
      });
    }

    // Default: action === 'resolve' (keep current provider, close dispute)
    booking.dispute.status = 'resolved';
    booking.dispute.resolvedAt = new Date();
    booking.dispute.resolvedBy = req.user._id;
    booking.dispute.adminNotes = String(adminNotes || '').trim();
    booking.timeline.push({
      status: booking.status,
      note: `Admin marked breakdown dispute resolved${adminNotes ? `: ${adminNotes.trim()}` : '.'}`,
      updatedBy: req.user._id,
      actorRole: 'admin',
      timestamp: new Date(),
    });
    await booking.save();

    await booking.populate('farmerId', 'name phone email role village tehsil district');
    await booking.populate('providerId', 'name phone email role businessName');

    await notifyUser({
      userId: booking.farmerId?._id || booking.farmerId,
      bookingId: booking._id,
      eventType: EVENTS.SYSTEM_ALERT || 'system_alert',
      title: `✅ Dispute Reviewed (#${booking.bookingNumber})`,
      message: adminNotes.trim() || 'Admin reviewed your service breakdown dispute and marked it resolved.',
      data: { type: 'dispute_resolved', bookingId: String(booking._id) },
    });

    broadcastBookingUpdate(booking, { disputeStatus: 'resolved' });
    return res.status(200).json({
      success: true,
      message: 'Dispute marked as resolved.',
      booking,
    });
  } catch (error) {
    next(error);
  }
};

// 9. Payout Requests Management
const getPayoutRequests = async (req, res, next) => {
  try {
    const { status = 'all' } = req.query;

    let query = {};
    if (status !== 'all') {
      query.status = status;
    }

    const payouts = await PayoutRequest.find(query)
      .populate('userId', 'name phone email role')
      .populate('processedBy', 'name email')
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: payouts.length,
      payouts,
    });
  } catch (error) {
    next(error);
  }
};

// 10. Process Payout (Approve / Reject)
const processPayoutRequest = async (req, res, next) => {
  try {
    const { payoutId } = req.params;
    const { action, utrReference, adminNotes } = req.body; // action: 'approve' | 'reject'

    const payout = await PayoutRequest.findById(payoutId).populate('userId');
    if (!payout) {
      return res.status(404).json({ success: false, message: 'Payout request not found.' });
    }

    if (payout.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: `Payout request is already ${payout.status}.`,
      });
    }

    const wallet = await Wallet.findOne({ userId: payout.userId._id });

    if (action === 'approve') {
      payout.status = 'processed';
      payout.processedBy = req.user._id;
      payout.processedAt = new Date();
      payout.utrReference = utrReference || `UTR-${Date.now()}`;
      payout.adminNotes = adminNotes || 'Approved and processed via bank transfer.';

      if (wallet) {
        wallet.totalWithdrawn += payout.amount;
        await wallet.save();
      }

      await Transaction.findOneAndUpdate(
        { referenceId: payout._id, type: 'payout_withdrawal' },
        { status: 'completed', metadata: { utr: payout.utrReference } }
      );

      // Notify User
      await Notification.create({
        recipientId: payout.userId._id,
        recipientRole: payout.userRole,
        title: 'Payout Processed Successfully!',
        body: `₹${payout.amount} has been transferred to your bank account (UTR: ${payout.utrReference}).`,
        type: 'payout_update',
      });

      emitToUser(payout.userId._id, 'payout_completed', {
        amount: payout.amount,
        utr: payout.utrReference,
      });
    } else if (action === 'reject') {
      payout.status = 'rejected';
      payout.processedBy = req.user._id;
      payout.processedAt = new Date();
      payout.adminNotes = adminNotes || 'Payout request rejected by administration.';

      // Refund deducted balance back to user wallet
      if (wallet) {
        wallet.balance += payout.amount;
        await wallet.save();
      }

      await Transaction.findOneAndUpdate(
        { referenceId: payout._id, type: 'payout_withdrawal' },
        { status: 'reversed', balanceAfter: wallet ? wallet.balance : 0 }
      );

      await Notification.create({
        recipientId: payout.userId._id,
        recipientRole: payout.userRole,
        title: 'Payout Request Declined',
        body: `Your withdrawal of ₹${payout.amount} was returned to your balance. Note: ${payout.adminNotes}`,
        type: 'payout_update',
      });
    }

    await payout.save();

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: action === 'approve' ? 'PAYOUT_APPROVED' : 'PAYOUT_REJECTED',
      targetType: 'payout',
      targetId: payout._id,
      details: { amount: payout.amount, action, utrReference, adminNotes },
    });

    res.status(200).json({
      success: true,
      message: `Payout request marked as ${action.toUpperCase()}`,
      payout,
    });
  } catch (error) {
    next(error);
  }
};

// 11. Global Ledger & Transactions
const getAllTransactions = async (req, res, next) => {
  try {
    const { userRole, type, userId, page = 1, limit = 50 } = req.query;

    let query = {};
    if (userRole && userRole !== 'all') query.userRole = userRole;
    if (type && type !== 'all') query.type = type;
    if (userId) query.userId = userId;

    const total = await Transaction.countDocuments(query);
    const transactions = await Transaction.find(query)
      .populate('userId', 'name phone role')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));

    res.status(200).json({
      success: true,
      total,
      page: Number(page),
      transactions,
    });
  } catch (error) {
    next(error);
  }
};

// 12. Service Catalog Management (Add/Edit Service)
const createOrUpdateService = async (req, res, next) => {
  try {
    const { id } = req.params; // If id provided, update, else create
    const {
      title,
      category,
      description,
      machineryType,
      pricingModel,
      basePrice,
      minUnits,
      availableHours,
      hourPackages,
      extensionOptions,
      specifications,
      providerName,
      badgeTag,
      nextSlot,
      operatingArea,
      responseTime,
      features,
      rating,
      reviewsCount,
      isFeatured,
      isActive,
      imageUrl,
    } = req.body;

    let service;
    if (id) {
      service = await Service.findById(id);
      if (!service) return res.status(404).json({ success: false, message: 'Service not found.' });

      if (title) service.title = title;
      if (category) service.category = category;
      if (description) service.description = description;
      if (machineryType) service.machineryType = machineryType;
      if (pricingModel) service.pricingModel = pricingModel;
      if (basePrice !== undefined) service.basePrice = Number(basePrice);
      if (minUnits !== undefined) service.minUnits = Number(minUnits);
      if (availableHours !== undefined) {
        service.availableHours = Array.isArray(availableHours)
          ? availableHours.map((h) => Number(h)).filter((h) => h > 0)
          : [];
      }
      if (hourPackages !== undefined) {
        const cleanPkgs = Array.isArray(hourPackages)
          ? hourPackages
              .map((p) => ({
                hours: Number(p.hours),
                label: String(p.label || '').trim(),
                slotTime: String(p.slotTime || '').trim(),
                price: p.price !== '' && p.price !== null && p.price !== undefined ? Number(p.price) : null,
              }))
              .filter((p) => Number.isFinite(p.hours) && p.hours > 0)
          : [];
        service.hourPackages = cleanPkgs;
        if (cleanPkgs.length > 0) {
          service.availableHours = [...new Set(cleanPkgs.map((p) => p.hours))].sort((a, b) => a - b);
        }
      }
      if (extensionOptions !== undefined) {
        service.extensionOptions = Array.isArray(extensionOptions)
          ? extensionOptions
              .map((e) => ({
                hours: Number(e.hours),
                label: String(e.label || '').trim(),
                price: e.price !== '' && e.price !== null && e.price !== undefined ? Number(e.price) : null,
              }))
              .filter((e) => Number.isFinite(e.hours) && e.hours > 0)
          : [];
      }
      if (hourPackages !== undefined) {
        const cleanPkgs = Array.isArray(hourPackages)
          ? hourPackages
              .map((p) => ({
                hours: Number(p.hours),
                label: String(p.label || '').trim(),
                slotTime: String(p.slotTime || '').trim(),
                price: p.price !== '' && p.price !== null && p.price !== undefined ? Number(p.price) : null,
              }))
              .filter((p) => Number.isFinite(p.hours) && p.hours > 0)
          : [];
        service.hourPackages = cleanPkgs;
        if (cleanPkgs.length > 0) {
          service.availableHours = [...new Set(cleanPkgs.map((p) => p.hours))].sort((a, b) => a - b);
        }
      }
      if (extensionOptions !== undefined) {
        service.extensionOptions = Array.isArray(extensionOptions)
          ? extensionOptions
              .map((e) => ({
                hours: Number(e.hours),
                label: String(e.label || '').trim(),
                price: e.price !== '' && e.price !== null && e.price !== undefined ? Number(e.price) : null,
              }))
              .filter((e) => Number.isFinite(e.hours) && e.hours > 0)
          : [];
      }
      if (specifications) service.specifications = { ...service.specifications, ...specifications };
      if (providerName !== undefined) service.providerName = providerName;
      if (badgeTag !== undefined) service.badgeTag = badgeTag;
      if (nextSlot !== undefined) service.nextSlot = nextSlot;
      if (operatingArea !== undefined) service.operatingArea = operatingArea;
      if (responseTime !== undefined) service.responseTime = responseTime;
      if (features !== undefined) service.features = features;
      if (rating !== undefined) service.rating = Number(rating);
      if (reviewsCount !== undefined) service.reviewsCount = Number(reviewsCount);
      if (isFeatured !== undefined) service.isFeatured = isFeatured;
      if (isActive !== undefined) service.isActive = isActive;
      if (imageUrl !== undefined) service.imageUrl = imageUrl;
      if (req.body.approvalStatus !== undefined) service.approvalStatus = req.body.approvalStatus;
      if (req.body.rejectionReason !== undefined) service.rejectionReason = req.body.rejectionReason;

      if (service.providerId && (service.isActive === true || service.approvalStatus === 'approved')) {
        const provProfile = await ProviderProfile.findOne({ userId: service.providerId });
        if (!hasLinkedBankAccount(provProfile)) {
          return res.status(400).json({
            success: false,
            code: 'BANK_ACCOUNT_REQUIRED',
            message:
              'Cannot approve or activate service: The service provider has not linked a settlement bank account.',
          });
        }
        if (provProfile.kycStatus !== 'approved') {
          return res.status(400).json({
            success: false,
            code: 'PROVIDER_NOT_APPROVED',
            message:
              'Cannot approve or activate service: The service provider account is not yet approved.',
          });
        }
      }

      await service.save();

      await AuditLog.create({
        adminId: req.user._id,
        adminEmail: req.user.email,
        action: 'service_updated',
        targetId: service._id,
        targetType: 'service',
        details: { serviceTitle: service.title, changes: req.body },
      });
    } else {
      service = await Service.create({
        title,
        category,
        description,
        machineryType,
        pricingModel: pricingModel || 'per_hour',
        basePrice: Number(basePrice),
        minUnits: Number(minUnits) || 1,
        availableHours: Array.isArray(availableHours)
          ? availableHours.map((h) => Number(h)).filter((h) => h > 0)
          : [],
        hourPackages: Array.isArray(hourPackages)
          ? hourPackages
              .map((p) => ({
                hours: Number(p.hours),
                label: String(p.label || '').trim(),
                slotTime: String(p.slotTime || '').trim(),
                price: p.price !== '' && p.price !== null && p.price !== undefined ? Number(p.price) : null,
              }))
              .filter((p) => Number.isFinite(p.hours) && p.hours > 0)
          : [],
        extensionOptions: Array.isArray(extensionOptions)
          ? extensionOptions
              .map((e) => ({
                hours: Number(e.hours),
                label: String(e.label || '').trim(),
                price: e.price !== '' && e.price !== null && e.price !== undefined ? Number(e.price) : null,
              }))
              .filter((e) => Number.isFinite(e.hours) && e.hours > 0)
          : [],
        specifications: specifications || {},
        providerName: providerName || 'Rajesh Agricultural Services',
        badgeTag: badgeTag || 'Top Pick',
        nextSlot: nextSlot || 'Available today',
        operatingArea: operatingArea || 'Kalwar & 25 km radius',
        responseTime: responseTime || '< 30 mins',
        features: features || [],
        rating: rating !== undefined ? Number(rating) : 4.8,
        reviewsCount: reviewsCount !== undefined ? Number(reviewsCount) : 86,
        isFeatured: Boolean(isFeatured),
        isActive: isActive !== undefined ? Boolean(isActive) : true,
        imageUrl: imageUrl || '',
      });

      await AuditLog.create({
        adminId: req.user._id,
        adminEmail: req.user.email,
        action: 'service_created',
        targetId: service._id,
        targetType: 'service',
        details: { serviceTitle: service.title },
      });
    }

    res.status(200).json({
      success: true,
      message: id ? 'Service updated successfully' : 'Service created successfully',
      service,
    });
  } catch (error) {
    next(error);
  }
};

// 12b. Delete Service
const deleteService = async (req, res, next) => {
  try {
    const { id } = req.params;
    const service = await Service.findById(id);
    if (!service) {
      return res.status(404).json({ success: false, message: 'Service not found.' });
    }

    await Service.findByIdAndDelete(id);

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'service_deleted',
      targetId: id,
      targetType: 'service',
      details: { serviceTitle: service.title },
    });

    res.status(200).json({
      success: true,
      message: `Service "${service.title}" removed successfully.`,
    });
  } catch (error) {
    next(error);
  }
};

// 12c. Review Provider Service Approval
const reviewServiceApproval = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { approvalStatus, rejectionReason } = req.body;

    if (!['approved', 'rejected', 'pending'].includes(approvalStatus)) {
      return res.status(400).json({ success: false, message: 'Invalid approval status.' });
    }

    const service = await Service.findById(id).populate('category');
    if (!service) {
      return res.status(404).json({ success: false, message: 'Service not found.' });
    }

    if (approvalStatus === 'approved' && service.providerId) {
      const provProfile = await ProviderProfile.findOne({ userId: service.providerId });
      if (!hasLinkedBankAccount(provProfile)) {
        return res.status(400).json({
          success: false,
          code: 'BANK_ACCOUNT_REQUIRED',
          message:
            'Cannot approve service: The service provider has not linked a settlement bank account (Account Number & IFSC).',
        });
      }
      if (provProfile.kycStatus !== 'approved') {
        return res.status(400).json({
          success: false,
          code: 'PROVIDER_NOT_APPROVED',
          message:
            'Cannot approve service: Please verify and approve the service provider account first.',
        });
      }
    }

    service.approvalStatus = approvalStatus;
    if (approvalStatus === 'approved') {
      service.isActive = true;
      service.rejectionReason = '';
    } else if (approvalStatus === 'rejected') {
      service.isActive = false;
      service.rejectionReason = rejectionReason || 'Service did not meet platform guidelines';
    } else {
      service.isActive = false;
    }

    await service.save();

    if (approvalStatus === 'approved' && service.providerId) {
      const catName = service.category?.name ? String(service.category.name).trim() : '';
      const docUrls = Array.isArray(service.supportingDocuments)
        ? service.supportingDocuments.map((d) => d.fileUrl).filter(Boolean)
        : [];
      if (catName) {
        await ProviderProfile.updateOne(
          { userId: service.providerId },
          { $addToSet: { serviceCategories: catName } }
        );
      }
      if (docUrls.length > 0) {
        await ProviderProfile.updateOne(
          { userId: service.providerId },
          {
            $set: {
              'kycDocuments.$[doc].status': 'approved',
            },
          },
          { arrayFilters: [{ 'doc.fileUrl': { $in: docUrls } }] }
        );
      }
    }

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: `service_${approvalStatus}`,
      targetId: id,
      targetType: 'service',
      details: { serviceTitle: service.title, approvalStatus, rejectionReason },
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('service_approval_updated', {
        serviceId: service._id,
        approvalStatus: service.approvalStatus,
        providerId: service.providerId,
      });
    }

    res.status(200).json({
      success: true,
      message: `Service "${service.title}" has been ${approvalStatus}.`,
      service,
    });
  } catch (error) {
    next(error);
  }
};

// 13. Audit Logs (Superadmin & Staff Trail)
const getAuditLogs = async (req, res, next) => {
  try {
    const { actorRole, targetType, operatorId, search, limit = 200 } = req.query;
    const query = {};

    if (actorRole && actorRole !== 'all') {
      query.actorRole = actorRole === 'admin' ? { $in: ['admin', 'superadmin'] } : actorRole;
    }
    if (targetType && targetType !== 'all') {
      query.targetType = targetType;
    }
    if (operatorId && operatorId !== 'all') {
      query.adminId = operatorId;
    }
    if (search && search.trim()) {
      const rx = new RegExp(search.trim(), 'i');
      query.$or = [
        { action: rx },
        { adminName: rx },
        { adminEmail: rx },
        { staffRoleTitle: rx },
      ];
    }

    const rawLogs = await AuditLog.find(query)
      .populate('adminId', 'name email phone role staffRoleTitle')
      .sort({ createdAt: -1 })
      .limit(Math.min(500, Math.max(20, Number(limit) || 200)))
      .lean();

    const logs = rawLogs.map((log) => {
      const pop = log.adminId && typeof log.adminId === 'object' ? log.adminId : null;
      const isSuperadmin = pop ? pop.role === 'admin' : log.actorRole !== 'staff';
      return {
        ...log,
        operatorId: pop?._id || log.adminId,
        adminName: log.adminName || pop?.name || (isSuperadmin ? 'Super Administrator' : 'Staff Member'),
        adminEmail: log.adminEmail || pop?.email || pop?.phone || 'admin@profarmer.com',
        actorRole: isSuperadmin ? 'superadmin' : 'staff',
        staffRoleTitle:
          log.staffRoleTitle ||
          pop?.staffRoleTitle ||
          (isSuperadmin ? 'Super Administrator' : 'Staff Operator'),
      };
    });

    res.status(200).json({
      success: true,
      logs,
    });
  } catch (error) {
    next(error);
  }
};

// 14. Manual Commission Vesting Trigger
const triggerCommissionVesting = async (req, res, next) => {
  try {
    const { vestPendingCommissions } = require('../services/cronService');
    const result = await vestPendingCommissions();

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'MANUAL_COMMISSION_VESTING',
      targetType: 'system',
      targetId: req.user._id,
      details: result,
      ipAddress: req.ip || '',
    });

    res.status(200).json({
      success: true,
      message: `Successfully processed vesting sweep: ${result.count} commissions vested (Total: ₹${result.totalAmount.toLocaleString('en-IN')}).`,
      result,
    });
  } catch (error) {
    next(error);
  }
};

// 14. Verification History (already processed items)
const getVerificationHistory = async (req, res, next) => {
  try {
    const approvedFarmers = await FarmerProfile.find({ kycStatus: { $in: ['approved', 'rejected'] } })
      .populate('userId', 'name phone email status createdAt')
      .sort({ updatedAt: -1 })
      .limit(20);

    const approvedAgents = await AgentProfile.find({ kycStatus: { $in: ['approved', 'rejected'] } })
      .populate('userId', 'name phone email status createdAt')
      .sort({ updatedAt: -1 })
      .limit(20);

    const approvedProviders = await ProviderProfile.find({ kycStatus: { $in: ['approved', 'rejected'] } })
      .populate('userId', 'name phone email status createdAt')
      .sort({ updatedAt: -1 })
      .limit(20);

    res.status(200).json({
      success: true,
      history: {
        farmers: approvedFarmers.filter((f) => f.userId),
        agents: approvedAgents.filter((a) => a.userId),
        providers: approvedProviders.filter((p) => p.userId),
      },
    });
  } catch (error) {
    next(error);
  }
};

// 15. Admin Profile & Session details
const getAdminProfile = async (req, res, next) => {
  try {
    const admin = await User.findById(req.user._id).select('-password');
    const wallet = await Wallet.findOne({ userId: req.user._id });
    const isSuperadmin = admin.role === 'admin';
    res.status(200).json({
      success: true,
      admin: {
        ...admin.toObject(),
        walletBalance: wallet?.balance || 0,
        roleTitle: isSuperadmin
          ? admin.staffRoleTitle || 'Super Administrator'
          : admin.staffRoleTitle || 'Staff Operator',
        permissions: isSuperadmin ? ['ALL_PERMISSIONS'] : admin.accessPermissions || [],
        activeSessions: [
          { device: 'Admin Operations Console', ip: req.ip || '127.0.0.1', lastActive: new Date(), current: true },
        ],
      },
    });
  } catch (error) {
    next(error);
  }
};

// 16. Update Admin Profile
const updateAdminProfile = async (req, res, next) => {
  try {
    const { name, email, phone, currentPassword, newPassword } = req.body;
    const admin = await User.findById(req.user._id).select('+password');

    const changedFields = [];
    if (currentPassword && newPassword) {
      const isMatch = await admin.comparePassword(currentPassword);
      if (!isMatch) {
        return res.status(400).json({ success: false, message: 'Current password does not match.' });
      }
      admin.password = newPassword;
      changedFields.push('password');
    }

    if (name && name.trim() !== admin.name) {
      admin.name = name.trim();
      changedFields.push('name');
    }
    if (email && email.trim().toLowerCase() !== admin.email) {
      admin.email = email.trim().toLowerCase();
      changedFields.push('email');
    }
    if (phone && phone.trim() !== admin.phone) {
      admin.phone = phone.trim();
      changedFields.push('phone');
    }

    await admin.save();

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: admin.email,
      action: 'UPDATE_CONSOLE_PROFILE',
      targetType: admin.role === 'staff' ? 'staff' : 'system',
      targetId: admin._id,
      details: { updatedFields: changedFields, name: admin.name, email: admin.email },
      ipAddress: req.ip || '',
    });

    res.status(200).json({
      success: true,
      message: 'Admin profile updated successfully',
      admin: {
        _id: admin._id,
        name: admin.name,
        email: admin.email,
        phone: admin.phone,
        role: admin.role,
      },
    });
  } catch (error) {
    next(error);
  }
};

// 17. Category Management (Add/Edit Category)
const createOrUpdateCategory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, description, iconName, imageUrl, order, isActive, equipmentTags } = req.body;

    if (!id && !name) {
      return res.status(400).json({ success: false, message: 'Category name is required.' });
    }

    let category;
    if (id) {
      category = await Category.findById(id);
      if (!category) {
        return res.status(404).json({ success: false, message: 'Category not found.' });
      }

      if (name) {
        category.name = name.trim();
        category.slug = name
          .toLowerCase()
          .trim()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '');
      }
      if (description !== undefined) category.description = description;
      if (iconName) category.iconName = iconName;
      if (imageUrl !== undefined) category.imageUrl = imageUrl;
      if (order !== undefined) category.order = Number(order);
      if (isActive !== undefined) category.isActive = Boolean(isActive);
      if (equipmentTags !== undefined) {
        category.equipmentTags = Array.isArray(equipmentTags)
          ? equipmentTags.map((t) => String(t).trim()).filter(Boolean)
          : [];
      }

      await category.save();

      await AuditLog.create({
        adminId: req.user._id,
        adminEmail: req.user.email,
        action: 'category_updated',
        targetId: category._id,
        targetType: 'service',
        details: { categoryName: category.name, changes: req.body },
      });
    } else {
      const slug = name
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

      // Check unique
      const existing = await Category.findOne({ $or: [{ name: name.trim() }, { slug }] });
      if (existing) {
        return res.status(400).json({ success: false, message: 'Category with this name or slug already exists.' });
      }

      category = await Category.create({
        name: name.trim(),
        slug,
        description: description || '',
        iconName: iconName || 'agriculture',
        imageUrl: imageUrl || '',
        order: Number(order) || 0,
        isActive: isActive !== undefined ? Boolean(isActive) : true,
        equipmentTags: Array.isArray(equipmentTags)
          ? equipmentTags.map((t) => String(t).trim()).filter(Boolean)
          : [],
      });

      await AuditLog.create({
        adminId: req.user._id,
        adminEmail: req.user.email,
        action: 'category_created',
        targetId: category._id,
        targetType: 'service',
        details: { categoryName: category.name },
      });
    }

    res.status(200).json({
      success: true,
      message: id ? 'Category updated successfully' : 'Category created successfully',
      category,
    });
  } catch (error) {
    next(error);
  }
};

// 18. Delete Category
const deleteCategory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const cascade = req.query.cascade === 'true' || req.body?.cascade === true;
    const category = await Category.findById(id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found.' });
    }

    // Check if any services are mapped to this category
    const servicesCount = await Service.countDocuments({ category: id });
    if (servicesCount > 0) {
      if (cascade) {
        // Cascade delete all associated services
        await Service.deleteMany({ category: id });
      } else {
        return res.status(400).json({
          success: false,
          servicesCount,
          message: `Cannot delete category: ${servicesCount} active services are currently assigned to it. Please reassign or delete those services first.`,
        });
      }
    }

    await Category.findByIdAndDelete(id);

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'category_deleted',
      targetId: id,
      targetType: 'service',
      details: {
        categoryName: category.name,
        cascadeDeletedServices: cascade ? servicesCount : 0,
      },
    });

    res.status(200).json({
      success: true,
      message: `Category "${category.name}" ${cascade && servicesCount > 0 ? `and ${servicesCount} associated service(s) ` : ''}removed successfully.`,
    });
  } catch (error) {
    next(error);
  }
};

// 19. Onboard / Create New Farmer from Admin
const createFarmer = async (req, res, next) => {
  try {
    const {
      name,
      phone,
      email,
      password = 'Password@123',
      farmName,
      totalLandSize = 5,
      landUnit = 'acres',
      village,
      tehsilBlock,
      district = 'Ludhiana',
      state = 'Punjab',
      referredByAgentId,
      kycStatus = 'approved',
      initialWalletCredit = 0,
    } = req.body;

    if (!name || !phone) {
      return res.status(400).json({ success: false, message: 'Farmer name and phone number are required.' });
    }

    const cleanPhone = phone.trim().startsWith('+91') ? phone.trim() : `+91${phone.trim().replace(/^0+/, '')}`;

    // Check if phone already registered
    const existing = await User.findOne({ phone: cleanPhone });
    if (existing) {
      return res.status(400).json({ success: false, message: `A user with phone ${cleanPhone} already exists.` });
    }

    // Create User
    const user = await User.create({
      name: name.trim(),
      phone: cleanPhone,
      email: email ? email.trim().toLowerCase() : '',
      password,
      role: 'farmer',
      status: 'active',
      isPhoneVerified: true,
    });

    // Create Initial Parcel
    const parcels = [
      {
        name: `${farmName || name.trim() + "'s"} Main Parcel`,
        acreage: Number(totalLandSize) || 5,
        soilType: 'Alluvial Loam',
        irrigationSource: 'Tubewell',
        coordinates: { type: 'Point', coordinates: [75.8573, 30.901] },
      },
    ];

    // Create FarmerProfile
    const profile = await FarmerProfile.create({
      userId: user._id,
      farmName: farmName ? farmName.trim() : `${name.trim()}'s Agri Farm`,
      totalLandSize: Number(totalLandSize) || 5,
      landUnit,
      village: village ? village.trim() : '',
      tehsilBlock: tehsilBlock ? tehsilBlock.trim() : '',
      district: district ? district.trim() : 'Ludhiana',
      state,
      parcels,
      referredByAgentId: referredByAgentId || null,
      kycStatus,
    });

    // Create Wallet
    const wallet = await Wallet.create({
      userId: user._id,
      userRole: 'farmer',
      balance: Number(initialWalletCredit) || 0,
    });

    if (Number(initialWalletCredit) > 0) {
      await Transaction.create({
        walletId: wallet._id,
        userId: user._id,
        userRole: 'farmer',
        type: 'credit',
        amount: Number(initialWalletCredit),
        balanceAfter: wallet.balance,
        description: 'Direct Onboarding Agricultural Incentive Credit',
        referenceType: 'system_adjustment',
        status: 'completed',
      });
    }

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'farmer_created',
      targetId: user._id,
      targetType: 'farmer',
      details: { farmerName: user.name, phone: user.phone, landSize: profile.totalLandSize },
    });

    res.status(201).json({
      success: true,
      message: `Grower "${user.name}" onboarded successfully.`,
      farmer: {
        _id: user._id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        status: user.status,
        farmName: profile.farmName,
        totalLandSize: profile.totalLandSize,
        landUnit: profile.landUnit,
        village: profile.village,
        district: profile.district,
        kycStatus: profile.kycStatus,
        walletBalance: wallet.balance,
        parcels: profile.parcels,
      },
    });
  } catch (error) {
    next(error);
  }
};

// 20. Update Farmer Profile
const updateFarmer = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      name,
      phone,
      email,
      status,
      farmName,
      totalLandSize,
      landUnit,
      village,
      tehsilBlock,
      district,
      kycStatus,
      referredByAgentId,
    } = req.body;

    const user = await User.findById(id);
    if (!user || user.role !== 'farmer') {
      return res.status(404).json({ success: false, message: 'Farmer not found.' });
    }

    if (name) user.name = name.trim();
    if (phone) {
      const cleanPhone = normalizePhone(phone);
      if (cleanPhone !== user.phone) {
        // Check if another duplicate record exists with cleanPhone
        const duplicate = await User.findOne({ phone: cleanPhone, _id: { $ne: user._id } });
        if (duplicate) {
          await FarmerProfile.deleteMany({ userId: duplicate._id });
          await Wallet.deleteMany({ userId: duplicate._id });
          await User.deleteOne({ _id: duplicate._id });
        }
        user.phone = cleanPhone;
      }
    }
    if (email !== undefined) user.email = email.trim().toLowerCase();

    const isNowApproved = kycStatus === 'approved' || status === 'active';
    if (status) user.status = status;
    if (isNowApproved && (!status || status === 'active')) {
      user.status = 'active';
    }

    await user.save();

    let profile = await FarmerProfile.findOne({ userId: user._id });
    if (profile) {
      if (farmName !== undefined) profile.farmName = farmName.trim();
      if (totalLandSize !== undefined) profile.totalLandSize = Number(totalLandSize);
      if (landUnit !== undefined) profile.landUnit = landUnit;
      if (village !== undefined) profile.village = village.trim();
      if (tehsilBlock !== undefined) profile.tehsilBlock = tehsilBlock.trim();
      if (district !== undefined) profile.district = district.trim();
      if (kycStatus !== undefined) profile.kycStatus = kycStatus;
      if (isNowApproved) {
        profile.kycStatus = 'approved';
        profile.kycVerifiedAt = new Date();
      }
      if (referredByAgentId !== undefined) profile.referredByAgentId = referredByAgentId || null;
      await profile.save();
    }

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'farmer_updated',
      targetId: user._id,
      targetType: 'farmer',
      details: { farmerName: user.name, changes: req.body },
    });

    res.status(200).json({
      success: true,
      message: 'Farmer profile updated successfully.',
      user,
      profile,
    });
  } catch (error) {
    next(error);
  }
};

// 21. Add Land Parcel to Farmer
const addFarmerParcel = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, acreage, soilType = 'Alluvial Loam', irrigationSource = 'Tubewell', approachRoadNotes } = req.body;

    if (!name || !acreage) {
      return res.status(400).json({ success: false, message: 'Parcel name and acreage are required.' });
    }

    const profile = await FarmerProfile.findOne({ userId: id });
    if (!profile) {
      return res.status(404).json({ success: false, message: 'Farmer profile not found.' });
    }

    profile.parcels.push({
      name: name.trim(),
      acreage: Number(acreage),
      soilType,
      irrigationSource,
      approachRoadNotes: approachRoadNotes || '',
      coordinates: { type: 'Point', coordinates: [75.8573, 30.901] },
    });

    // Update totalLandSize
    profile.totalLandSize = profile.parcels.reduce((sum, p) => sum + (p.acreage || 0), 0);
    await profile.save();

    res.status(201).json({
      success: true,
      message: `Land parcel "${name}" registered. Total farm size updated to ${profile.totalLandSize} acres.`,
      parcels: profile.parcels,
      totalLandSize: profile.totalLandSize,
    });
  } catch (error) {
    next(error);
  }
};

// 22. Delete Land Parcel
const deleteFarmerParcel = async (req, res, next) => {
  try {
    const { id, parcelId } = req.params;

    const profile = await FarmerProfile.findOne({ userId: id });
    if (!profile) {
      return res.status(404).json({ success: false, message: 'Farmer profile not found.' });
    }

    profile.parcels = profile.parcels.filter((p) => p._id.toString() !== parcelId);
    profile.totalLandSize = profile.parcels.reduce((sum, p) => sum + (p.acreage || 0), 0);
    await profile.save();

    res.status(200).json({
      success: true,
      message: 'Parcel removed successfully.',
      parcels: profile.parcels,
      totalLandSize: profile.totalLandSize,
    });
  } catch (error) {
    next(error);
  }
};

// 23. Credit Farmer Wallet / Direct Agri-Subsidy
const creditFarmerWallet = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { amount, description = 'Direct Agricultural Subsidy Credit' } = req.body;

    const numAmount = Number(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid credit amount is required.' });
    }

    let wallet = await Wallet.findOne({ userId: id });
    if (!wallet) {
      wallet = await Wallet.create({ userId: id, userRole: 'farmer', balance: 0 });
    }

    wallet.balance += numAmount;
    await wallet.save();

    await Transaction.create({
      walletId: wallet._id,
      userId: id,
      userRole: 'farmer',
      type: 'credit',
      amount: numAmount,
      balanceAfter: wallet.balance,
      description,
      referenceType: 'system_adjustment',
      status: 'completed',
    });

    emitToUser(id, 'wallet_credited', {
      amount: numAmount,
      newBalance: wallet.balance,
      description,
    });

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'wallet_credited',
      targetId: id,
      targetType: 'payout',
      details: { amount: numAmount, description },
    });

    res.status(200).json({
      success: true,
      message: `Credited ₹${numAmount.toLocaleString()} to farmer wallet. New balance: ₹${wallet.balance.toLocaleString()}`,
      walletBalance: wallet.balance,
    });
  } catch (error) {
    next(error);
  }
};

// Credit or adjust Agent commission wallet
const creditAgentWallet = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { amount, description = 'Agent Performance Bonus / Commission Credit' } = req.body;

    const numAmount = Number(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid credit amount is required.' });
    }

    const agentUser = await User.findById(id);
    if (!agentUser || agentUser.role !== 'agent') {
      return res.status(404).json({ success: false, message: 'Agent not found.' });
    }

    let wallet = await Wallet.findOne({ userId: id });
    if (!wallet) {
      wallet = await Wallet.create({ userId: id, userRole: 'agent', balance: 0 });
    }

    wallet.balance += numAmount;
    wallet.totalEarned = (wallet.totalEarned || 0) + numAmount;
    await wallet.save();

    await Transaction.create({
      walletId: wallet._id,
      userId: id,
      userRole: 'agent',
      type: 'credit',
      amount: numAmount,
      balanceAfter: wallet.balance,
      description,
      referenceType: 'system_adjustment',
      status: 'completed',
    });

    emitToUser(id, 'wallet_credited', {
      amount: numAmount,
      newBalance: wallet.balance,
      description,
    });

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'wallet_credited',
      targetId: id,
      targetType: 'payout',
      details: { agentName: agentUser.name, amount: numAmount, description },
    });

    res.status(200).json({
      success: true,
      message: `Credited ₹${numAmount.toLocaleString()} to ${agentUser.name}'s wallet. New available balance: ₹${wallet.balance.toLocaleString()}`,
      walletBalance: wallet.balance,
    });
  } catch (error) {
    next(error);
  }
};

// 24. Get Full 360° Farmer Dossier
const getFarmerDossier = async (req, res, next) => {
  try {
    const { id } = req.params;

    const user = await User.findById(id).select('-password');
    if (!user) {
      return res.status(404).json({ success: false, message: 'Farmer not found.' });
    }

    const profile = await FarmerProfile.findOne({ userId: id }).populate('referredByAgentId', 'name phone email');
    const wallet = await Wallet.findOne({ userId: id });
    const transactions = await Transaction.find({ userId: id }).sort({ createdAt: -1 });
    const bookings = await Booking.find({ farmerId: id })
      .populate('serviceId', 'title machineryType pricingModel basePrice imageUrl')
      .sort({ createdAt: -1 });
    const soilReports = await SoilReport.find({ farmerId: id }).sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      dossier: {
        user,
        profile,
        wallet: wallet ? { balance: wallet.balance, currency: 'INR' } : { balance: 0, currency: 'INR' },
        transactions,
        bookings,
        soilReports,
      },
    });
  } catch (error) {
    next(error);
  }
};

// 25. Commission Records
const getCommissionRecords = async (req, res, next) => {
  try {
    const { status, agentId, page = 1, limit = 50 } = req.query;
    let query = {};
    if (status && status !== 'all') query.status = status;
    if (agentId) query.agentId = agentId;

    const total = await CommissionRecord.countDocuments(query);
    const commissions = await CommissionRecord.find(query)
      .populate('agentId', 'name phone')
      .populate('farmerId', 'name phone')
      .populate('bookingId', 'bookingNumber pricing scheduledDate status')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));

    res.status(200).json({
      success: true,
      total,
      commissions,
    });
  } catch (error) {
    next(error);
  }
};

// 26. Onboard Agent
const normalizeVillageList = (villages) => {
  if (villages === undefined || villages === null) return [];
  const rawList = Array.isArray(villages)
    ? villages
    : typeof villages === 'string'
      ? villages.split(',')
      : [villages];

  const seen = new Set();
  const normalized = [];
  for (const item of rawList) {
    const vName = (typeof item === 'string' ? item : item?.villageName || '').trim();
    if (!vName) continue;
    const key = vName.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push({
        villageName: vName,
        district: typeof item === 'object' && item?.district ? String(item.district).trim() : '',
      });
    }
  }
  return normalized;
};

const findVillageConflictAgent = async (villageName, excludeUserId = null) => {
  const escaped = String(villageName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const query = {
    'coverageClusters.villageName': { $regex: new RegExp(`^${escaped}$`, 'i') },
  };
  if (excludeUserId) {
    query.userId = { $ne: excludeUserId };
  }
  const conflictProfile = await AgentProfile.findOne(query).populate(
    'userId',
    'name phone email status createdAt'
  );
  if (!conflictProfile || !conflictProfile.userId) return null;

  const matchedCluster = conflictProfile.coverageClusters.find(
    (c) => c.villageName.trim().toLowerCase() === villageName.trim().toLowerCase()
  );

  return {
    villageName: matchedCluster?.villageName || villageName.trim(),
    agent: {
      _id: conflictProfile.userId._id,
      name: conflictProfile.userId.name,
      phone: conflictProfile.userId.phone,
      email: conflictProfile.userId.email || '',
      status: conflictProfile.userId.status,
      agentCode: conflictProfile.agentCode,
      kycStatus: conflictProfile.kycStatus,
      totalReferredFarmers: conflictProfile.totalReferredFarmers || 0,
      activeFarmersCount: conflictProfile.activeFarmersCount || 0,
      coverageClusters: conflictProfile.coverageClusters || [],
    },
    profileDoc: conflictProfile,
  };
};

const createAgent = async (req, res, next) => {
  try {
    const {
      name,
      phone,
      email,
      password = 'Password@123',
      villages = [],
      district = 'Jaipur',
      kycStatus = 'approved',
      reassignFromAgent = false,
    } = req.body;

    if (!name || !phone) {
      return res.status(400).json({ success: false, message: 'Agent name and phone number are required.' });
    }

    const parsedVillages = normalizeVillageList(villages);
    if (parsedVillages.length > 1) {
      return res.status(400).json({
        success: false,
        code: 'ONE_AGENT_ONE_VILLAGE',
        message: 'One agent can only be assigned one village.',
      });
    }

    const cleanPhone = phone.trim().startsWith('+91') ? phone.trim() : `+91${phone.trim().replace(/^0+/, '')}`;

    const existing = await User.findOne({ phone: cleanPhone });
    if (existing) {
      return res.status(400).json({ success: false, message: `User with phone ${cleanPhone} already exists.` });
    }

    let conflict = null;
    if (parsedVillages.length === 1) {
      conflict = await findVillageConflictAgent(parsedVillages[0].villageName);
      if (conflict && !reassignFromAgent) {
        return res.status(409).json({
          success: false,
          code: 'VILLAGE_ALREADY_ASSIGNED',
          message: `Village "${conflict.villageName}" is already assigned to agent ${conflict.agent.name} (${conflict.agent.agentCode}).`,
          conflict: {
            villageName: conflict.villageName,
            agent: conflict.agent,
          },
        });
      }
    }

    if (conflict && reassignFromAgent) {
      conflict.profileDoc.coverageClusters = conflict.profileDoc.coverageClusters.filter(
        (c) => c.villageName.trim().toLowerCase() !== parsedVillages[0].villageName.toLowerCase()
      );
      await conflict.profileDoc.save();
    }

    const user = await User.create({
      name: name.trim(),
      phone: cleanPhone,
      email: email ? email.trim().toLowerCase() : '',
      password,
      role: 'agent',
      status: 'active',
      isPhoneVerified: true,
    });

    const agentCode = `AG-${Math.floor(1000 + Math.random() * 9000)}`;

    const coverageClusters = parsedVillages.map((v) => ({
      villageName: v.villageName,
      district: v.district || district,
      farmerCount: 0,
    }));

    const profile = await AgentProfile.create({
      userId: user._id,
      agentCode,
      coverageClusters,
      kycStatus,
    });

    await Wallet.create({
      userId: user._id,
      userRole: 'agent',
      balance: 0,
    });

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'agent_created',
      targetId: user._id,
      targetType: 'agent',
      details: { agentName: user.name, agentCode, phone: user.phone },
    });

    res.status(201).json({
      success: true,
      message: `Field Agent "${user.name}" (${agentCode}) onboarded successfully.`,
      agent: {
        _id: user._id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        agentCode: profile.agentCode,
        coverageClusters: profile.coverageClusters,
        kycStatus: profile.kycStatus,
        status: user.status,
      },
    });
  } catch (error) {
    next(error);
  }
};

// 27. Update Agent
const updateAgent = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, phone, email, status, kycStatus, villages, district, reassignFromAgent = false } = req.body;

    const user = await User.findById(id);
    if (!user || user.role !== 'agent') {
      return res.status(404).json({ success: false, message: 'Agent not found.' });
    }

    let profile = await AgentProfile.findOne({ userId: user._id });

    let parsedVillages = null;
    let conflict = null;
    if (villages !== undefined) {
      parsedVillages = normalizeVillageList(villages);
      if (parsedVillages.length > 1) {
        return res.status(400).json({
          success: false,
          code: 'ONE_AGENT_ONE_VILLAGE',
          message: 'One agent can only be assigned one village.',
        });
      }

      if (parsedVillages.length === 1) {
        conflict = await findVillageConflictAgent(parsedVillages[0].villageName, user._id);
        if (conflict && !reassignFromAgent) {
          return res.status(409).json({
            success: false,
            code: 'VILLAGE_ALREADY_ASSIGNED',
            message: `Village "${conflict.villageName}" is already assigned to agent ${conflict.agent.name} (${conflict.agent.agentCode}).`,
            conflict: {
              villageName: conflict.villageName,
              agent: conflict.agent,
            },
          });
        }
      }
    }

    if (conflict && reassignFromAgent) {
      conflict.profileDoc.coverageClusters = conflict.profileDoc.coverageClusters.filter(
        (c) => c.villageName.trim().toLowerCase() !== parsedVillages[0].villageName.toLowerCase()
      );
      await conflict.profileDoc.save();
    }

    if (name) user.name = name.trim();
    if (phone) {
      const cleanPhone = phone.trim().startsWith('+91') ? phone.trim() : `+91${phone.trim().replace(/^0+/, '')}`;
      user.phone = cleanPhone;
    }
    if (email !== undefined) user.email = email.trim().toLowerCase();
    if (status) user.status = status;
    await user.save();

    if (profile) {
      if (kycStatus) profile.kycStatus = kycStatus;
      if (parsedVillages !== null) {
        profile.coverageClusters = parsedVillages.map((v) => {
          const existing = profile.coverageClusters.find(
            (c) => c.villageName.toLowerCase() === v.villageName.toLowerCase()
          );
          return {
            villageName: v.villageName,
            district:
              v.district || district || profile.coverageClusters[0]?.district || 'Jaipur',
            farmerCount: existing ? existing.farmerCount : 0,
            isVisited: existing ? existing.isVisited : false,
            visited: existing ? existing.visited : false,
            lastVisit: existing ? existing.lastVisit : null,
          };
        });
      }
      await profile.save();
    }

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'agent_updated',
      targetId: user._id,
      targetType: 'agent',
      details: { agentName: user.name, changes: req.body },
    });

    res.status(200).json({
      success: true,
      message: 'Agent updated successfully.',
      user,
      profile,
    });
  } catch (error) {
    next(error);
  }
};

// 28. Onboard Provider Fleet
const createProvider = async (req, res, next) => {
  try {
    const {
      name,
      phone,
      email,
      password = 'Password@123',
      enterpriseName,
      primaryCategory = 'Land Preparation & Tillage',
      coverageRadiusKm = 25,
      machineryType = 'Tractor 4WD',
      machineryModel = 'John Deere 5310 4WD',
      regPlateNumber = 'PB-10-AZ-1122',
      horsepower = 55,
      kycStatus = 'approved',
      bankAccountHolder,
      bankName,
      bankAccountNumber,
      bankIfsc,
      bankDetails,
    } = req.body;

    if (!name || !phone || !enterpriseName) {
      return res.status(400).json({ success: false, message: 'Owner name, phone, and enterprise name are required.' });
    }

    const cleanBankAcc = String(bankAccountNumber || bankDetails?.accountNumber || '').trim();
    const cleanBankIfsc = String(bankIfsc || bankDetails?.ifsc || '').trim().toUpperCase();
    const hasBank = cleanBankAcc.length > 0 && cleanBankIfsc.length > 0;

    if (kycStatus === 'approved' && !hasBank) {
      return res.status(400).json({
        success: false,
        code: 'BANK_ACCOUNT_REQUIRED',
        message:
          'Settlement bank account details (Account Number & IFSC) are required to onboard an approved service provider.',
      });
    }

    const effectiveKycStatus = hasBank ? kycStatus : 'pending';
    const effectiveUserStatus = effectiveKycStatus === 'approved' ? 'active' : 'pending_verification';

    const cleanPhone = phone.trim().startsWith('+91') ? phone.trim() : `+91${phone.trim().replace(/^0+/, '')}`;

    const existing = await User.findOne({ phone: cleanPhone });
    if (existing) {
      return res.status(400).json({ success: false, message: `User with phone ${cleanPhone} already exists.` });
    }

    const user = await User.create({
      name: name.trim(),
      phone: cleanPhone,
      email: email ? email.trim().toLowerCase() : '',
      password,
      role: 'provider',
      status: effectiveUserStatus,
      isPhoneVerified: true,
    });

    const contractorId = `PRV-${Math.floor(1000 + Math.random() * 9000)}`;

    const fleet = [
      {
        machineryType,
        model: machineryModel,
        horsepower: Number(horsepower) || 55,
        year: 2023,
        regPlateNumber,
        implements: ['Disc Harrow', 'Rotavator'],
        isAvailable: true,
      },
    ];

    const profile = await ProviderProfile.create({
      userId: user._id,
      contractorId,
      enterpriseName: enterpriseName.trim(),
      primaryCategory,
      coverageRadiusKm: Number(coverageRadiusKm) || 25,
      machineryFleet: fleet,
      isOnline: hasBank && effectiveKycStatus === 'approved',
      kycStatus: effectiveKycStatus,
      bankDetails: hasBank
        ? {
            accountHolder: String(bankAccountHolder || bankDetails?.accountHolder || name || '').trim(),
            accountNumber: cleanBankAcc,
            ifsc: cleanBankIfsc,
            bankName: String(bankName || bankDetails?.bankName || 'Commercial Bank').trim(),
            isVerified: effectiveKycStatus === 'approved',
          }
        : undefined,
    });

    await Wallet.create({
      userId: user._id,
      userRole: 'provider',
      balance: 0,
    });

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'provider_created',
      targetId: user._id,
      targetType: 'provider',
      details: { enterpriseName: profile.enterpriseName, contractorId },
    });

    res.status(201).json({
      success: true,
      message: `Fleet Provider "${profile.enterpriseName}" (${contractorId}) onboarded successfully.`,
      provider: {
        _id: user._id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        contractorId: profile.contractorId,
        enterpriseName: profile.enterpriseName,
        fleet: profile.fleet,
        isOnline: profile.isOnline,
        status: user.status,
      },
    });
  } catch (error) {
    next(error);
  }
};

// 29. Update Provider
const updateProvider = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      name,
      phone,
      email,
      status,
      enterpriseName,
      coverageRadiusKm,
      isOnline,
      kycStatus,
      bankAccountHolder,
      bankName,
      bankAccountNumber,
      bankIfsc,
      bankDetails,
    } = req.body;

    const user = await User.findById(id);
    if (!user || user.role !== 'provider') {
      return res.status(404).json({ success: false, message: 'Provider not found.' });
    }

    let profile = await ProviderProfile.findOne({ userId: user._id });
    if (profile) {
      const incomingAcc =
        bankAccountNumber !== undefined
          ? String(bankAccountNumber).trim()
          : bankDetails?.accountNumber !== undefined
          ? String(bankDetails.accountNumber).trim()
          : undefined;
      const incomingIfsc =
        bankIfsc !== undefined
          ? String(bankIfsc).trim().toUpperCase()
          : bankDetails?.ifsc !== undefined
          ? String(bankDetails.ifsc).trim().toUpperCase()
          : undefined;
      const incomingHolder =
        bankAccountHolder !== undefined
          ? String(bankAccountHolder).trim()
          : bankDetails?.accountHolder !== undefined
          ? String(bankDetails.accountHolder).trim()
          : undefined;
      const incomingBankName =
        bankName !== undefined
          ? String(bankName).trim()
          : bankDetails?.bankName !== undefined
          ? String(bankDetails.bankName).trim()
          : undefined;

      if (
        incomingAcc !== undefined ||
        incomingIfsc !== undefined ||
        incomingHolder !== undefined ||
        incomingBankName !== undefined
      ) {
        profile.bankDetails = {
          accountHolder: incomingHolder ?? profile.bankDetails?.accountHolder ?? user.name,
          accountNumber: incomingAcc ?? profile.bankDetails?.accountNumber ?? '',
          ifsc: incomingIfsc ?? profile.bankDetails?.ifsc ?? '',
          bankName: incomingBankName ?? profile.bankDetails?.bankName ?? '',
          isVerified: Boolean(profile.bankDetails?.isVerified),
        };
      }
    }

    const bankReady = hasLinkedBankAccount(profile);
    const wantsApproval =
      kycStatus === 'approved' ||
      status === 'active' ||
      status === 'approved' ||
      Boolean(isOnline) === true;

    if (wantsApproval && !bankReady) {
      return res.status(400).json({
        success: false,
        code: 'BANK_ACCOUNT_REQUIRED',
        message:
          'Cannot approve, activate, or set online a service provider without a linked settlement bank account (Account Number & IFSC).',
      });
    }

    if (name) user.name = name.trim();
    if (phone) {
      const cleanPhone = phone.trim().startsWith('+91') ? phone.trim() : `+91${phone.trim().replace(/^0+/, '')}`;
      user.phone = cleanPhone;
    }
    if (email !== undefined) user.email = email.trim().toLowerCase();
    if (status) user.status = status === 'approved' ? 'active' : status;
    await user.save();

    if (profile) {
      if (enterpriseName) profile.enterpriseName = enterpriseName.trim();
      if (coverageRadiusKm !== undefined) profile.coverageRadiusKm = Number(coverageRadiusKm);
      if (isOnline !== undefined) profile.isOnline = bankReady ? Boolean(isOnline) : false;
      if (!bankReady) profile.isOnline = false;
      if (kycStatus) {
        profile.kycStatus = kycStatus;
        if (kycStatus === 'approved' && profile.bankDetails) {
          profile.bankDetails.isVerified = true;
        }
      }
      await profile.save();
    }

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'provider_updated',
      targetId: user._id,
      targetType: 'provider',
      details: { enterpriseName: profile?.enterpriseName, changes: req.body },
    });

    res.status(200).json({
      success: true,
      message: 'Provider updated successfully.',
      user,
      profile,
    });
  } catch (error) {
    next(error);
  }
};

const DEFAULT_BOOKING_CONFIG = {
  bookingHoursOptions: [2, 4, 6, 8],
  extensionHoursOptions: [1, 2, 4],
  collectPaymentBeforeService: true,
  broadcastToAllProviders: false,
  alternativeServiceCharge: 0,
  providerCommissionPercent: 15,
  agentCommissionPercent: 10,
  defaultTimeSlots: [
    '6:00 AM - 8:00 AM',
    '8:00 AM - 10:00 AM',
    '10:00 AM - 12:00 PM',
    '12:00 PM - 2:00 PM',
    '2:00 PM - 4:00 PM',
    '4:00 PM - 6:00 PM',
  ],
};

// Get Booking & Hours Configuration
const getBookingConfig = async (req, res, next) => {
  try {
    const setting = await SystemSetting.findOne({ key: 'booking_config' }).lean();
    const config = {
      ...DEFAULT_BOOKING_CONFIG,
      ...(setting?.value || {}),
      collectPaymentBeforeService: true,
    };
    res.status(200).json({
      success: true,
      config,
    });
  } catch (error) {
    next(error);
  }
};

// Update Booking & Hours Configuration
const updateBookingConfig = async (req, res, next) => {
  try {
    const {
      bookingHoursOptions,
      extensionHoursOptions,
      collectPaymentBeforeService,
      broadcastToAllProviders,
      alternativeServiceCharge,
      providerCommissionPercent,
      agentCommissionPercent,
      defaultTimeSlots,
    } = req.body;

    const existing = await SystemSetting.findOne({ key: 'booking_config' });
    const prev = existing?.value || DEFAULT_BOOKING_CONFIG;

    const resolvedProvComm =
      providerCommissionPercent !== undefined && Number.isFinite(Number(providerCommissionPercent))
        ? Number(providerCommissionPercent)
        : Number(prev.providerCommissionPercent ?? DEFAULT_BOOKING_CONFIG.providerCommissionPercent);

    const resolvedAgentComm =
      agentCommissionPercent !== undefined && Number.isFinite(Number(agentCommissionPercent))
        ? Number(agentCommissionPercent)
        : Number(prev.agentCommissionPercent ?? DEFAULT_BOOKING_CONFIG.agentCommissionPercent);

    if (resolvedProvComm < 0 || resolvedProvComm > 100) {
      return res.status(400).json({
        success: false,
        message: 'Service provider commission percentage must be between 0% and 100%.',
      });
    }

    if (resolvedAgentComm < 0 || resolvedAgentComm > 100) {
      return res.status(400).json({
        success: false,
        message: 'Field agent commission percentage must be between 0% and 100%.',
      });
    }

    if (resolvedAgentComm > resolvedProvComm) {
      return res.status(400).json({
        success: false,
        message: `Agent referral commission (${resolvedAgentComm}%) cannot exceed Service Provider platform commission (${resolvedProvComm}%), otherwise total payouts exceed 100%.`,
      });
    }

    const cleanHours = (arr, fallback) => {
      if (!Array.isArray(arr)) return fallback;
      const parsed = [...new Set(arr.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))];
      return parsed.length > 0 ? parsed.sort((a, b) => a - b) : fallback;
    };

    const updatedValue = {
      bookingHoursOptions: cleanHours(bookingHoursOptions, prev.bookingHoursOptions || DEFAULT_BOOKING_CONFIG.bookingHoursOptions),
      extensionHoursOptions: cleanHours(extensionHoursOptions, prev.extensionHoursOptions || DEFAULT_BOOKING_CONFIG.extensionHoursOptions),
      collectPaymentBeforeService: true,
      broadcastToAllProviders:
        broadcastToAllProviders !== undefined
          ? Boolean(broadcastToAllProviders)
          : Boolean(prev.broadcastToAllProviders),
      alternativeServiceCharge:
        alternativeServiceCharge !== undefined && Number.isFinite(Number(alternativeServiceCharge))
          ? Math.max(0, Number(alternativeServiceCharge))
          : Math.max(0, Number(prev.alternativeServiceCharge ?? DEFAULT_BOOKING_CONFIG.alternativeServiceCharge) || 0),
      providerCommissionPercent: Number(resolvedProvComm.toFixed(2)),
      agentCommissionPercent: Number(resolvedAgentComm.toFixed(2)),
      defaultTimeSlots:
        Array.isArray(defaultTimeSlots) && defaultTimeSlots.length > 0
          ? defaultTimeSlots.map((s) => String(s).trim()).filter(Boolean)
          : (prev.defaultTimeSlots || DEFAULT_BOOKING_CONFIG.defaultTimeSlots),
    };

    await SystemSetting.findOneAndUpdate(
      { key: 'booking_config' },
      { $set: { value: updatedValue, updatedBy: req.user?._id } },
      { upsert: true, new: true }
    );

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email || '',
      action: 'UPDATE_BOOKING_AND_COMMISSION_SETTINGS',
      targetType: 'system',
      targetId: req.user._id,
      details: {
        providerCommissionPercent: updatedValue.providerCommissionPercent,
        agentCommissionPercent: updatedValue.agentCommissionPercent,
        alternativeServiceCharge: updatedValue.alternativeServiceCharge,
        broadcastToAllProviders: updatedValue.broadcastToAllProviders,
        bookingHoursOptions: updatedValue.bookingHoursOptions,
        extensionHoursOptions: updatedValue.extensionHoursOptions,
      },
      ipAddress: req.ip || '',
    });

    res.status(200).json({
      success: true,
      message: 'Booking hours & payment settings updated.',
      config: updatedValue,
    });
  } catch (error) {
    next(error);
  }
};

const getRazorpaySettings = async (req, res, next) => {
  try {
    const setting = await SystemSetting.findOne({ key: 'razorpay' });
    const currentKeyId = getKeyId();
    const currentSecret = getKeySecret();
    const currentWebhook = getWebhookSecret();

    const maskedSecret = currentSecret && currentSecret.length > 8
      ? `${currentSecret.slice(0, 4)}${'*'.repeat(currentSecret.length - 8)}${currentSecret.slice(-4)}`
      : '********';

    res.status(200).json({
      success: true,
      settings: {
        keyId: setting?.value?.keyId || currentKeyId,
        keySecretMasked: maskedSecret,
        webhookSecret: setting?.value?.webhookSecret || currentWebhook,
        isLiveMode: setting?.value?.isLiveMode !== undefined
          ? setting.value.isLiveMode
          : currentKeyId.startsWith('rzp_live'),
        updatedAt: setting?.updatedAt || null,
        isConfiguredInDb: Boolean(setting?.value?.keyId),
      },
    });
  } catch (error) {
    next(error);
  }
};

const updateRazorpaySettings = async (req, res, next) => {
  try {
    const { keyId, keySecret, webhookSecret, isLiveMode } = req.body;

    if (!keyId || !keyId.trim().startsWith('rzp_')) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Razorpay Key ID. Must start with rzp_test_ or rzp_live_.',
      });
    }

    let existingSetting = await SystemSetting.findOne({ key: 'razorpay' });
    const effectiveSecret = (keySecret && keySecret.trim().length > 0 && !keySecret.includes('*'))
      ? keySecret.trim()
      : (existingSetting?.value?.keySecret || getKeySecret());

    const payload = {
      keyId: keyId.trim(),
      keySecret: effectiveSecret,
      webhookSecret: webhookSecret?.trim() || getWebhookSecret(),
      isLiveMode: Boolean(isLiveMode !== undefined ? isLiveMode : keyId.startsWith('rzp_live')),
    };

    const setting = await SystemSetting.findOneAndUpdate(
      { key: 'razorpay' },
      { value: payload, updatedBy: req.user._id },
      { upsert: true, new: true }
    );

    // Apply immediately to runtime Razorpay instance
    setDynamicConfig(payload);

    // Audit log
    await AuditLog.create({
      action: 'UPDATE_RAZORPAY_KEYS',
      adminId: req.user._id,
      adminEmail: req.user.email || '',
      targetType: 'system',
      targetId: req.user._id,
      details: {
        keyId: payload.keyId,
        isLiveMode: payload.isLiveMode,
      },
      ipAddress: req.ip || '',
    });

    res.status(200).json({
      success: true,
      message: 'Razorpay keys updated successfully in database.',
      settings: {
        keyId: payload.keyId,
        isLiveMode: payload.isLiveMode,
        updatedAt: setting.updatedAt,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Send Push Broadcast or Individual Notifications from Admin Console
 */
const haversineDistanceKm = (lat1, lng1, lat2, lng2) => {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lng1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lng2)
  ) {
    return Infinity;
  }
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const resolveSegmentRecipients = async ({
  roles = ['farmer', 'provider', 'agent'],
  district = '',
  village = '',
  locationAddress = '',
  lat = null,
  lng = null,
  radiusKm = 25,
  sector = '',
  farmerSectorMode = 'all_in_location',
}) => {
  const validRoles = (Array.isArray(roles) ? roles : [roles]).filter((r) =>
    ['farmer', 'provider', 'agent'].includes(r)
  );
  const activeRoles = validRoles.length > 0 ? validRoles : ['farmer', 'provider', 'agent'];

  const cleanDistrict = district && district !== 'all' ? String(district).trim().toLowerCase() : '';
  const cleanVillage = village && village !== 'all' ? String(village).trim().toLowerCase() : '';
  const cleanAddress = locationAddress ? String(locationAddress).trim().toLowerCase() : '';
  const centerLat = lat !== null && lat !== '' && Number.isFinite(Number(lat)) ? Number(lat) : null;
  const centerLng = lng !== null && lng !== '' && Number.isFinite(Number(lng)) ? Number(lng) : null;
  const hasGeoFilter = centerLat !== null && centerLng !== null;
  const effectiveRadiusKm = Math.max(1, Number(radiusKm) || 25);
  const cleanSector = sector && sector !== 'all' ? String(sector).trim() : '';

  const users = await User.find({
    role: { $in: activeRoles },
    status: { $ne: 'suspended' },
  });

  if (!cleanDistrict && !cleanVillage && !hasGeoFilter && !cleanSector) {
    return users;
  }

  const [farmerProfiles, agentProfiles, providerProfiles, categories, services, bookings] =
    await Promise.all([
      FarmerProfile.find()
        .select('userId village tehsilBlock district state location parcels referredByAgentId')
        .lean(),
      AgentProfile.find().select('userId coverageClusters').lean(),
      ProviderProfile.find()
        .select('userId primaryCategory serviceCategories serviceTags machineryFleet baseDepotLocation coverageRadiusKm')
        .lean(),
      cleanSector ? Category.find().lean() : Promise.resolve([]),
      cleanSector ? Service.find().select('_id providerId category title machineryType').lean() : Promise.resolve([]),
      cleanDistrict || cleanVillage || cleanSector
        ? Booking.find().select('farmerId providerId serviceId parcelDetails').lean()
        : Promise.resolve([]),
    ]);

  const farmerMap = new Map(farmerProfiles.map((p) => [String(p.userId), p]));
  const agentMap = new Map(agentProfiles.map((p) => [String(p.userId), p]));
  const providerMap = new Map(providerProfiles.map((p) => [String(p.userId), p]));

  // Resolve sector keywords & matching serviceIds
  let sectorKeywords = [];
  const sectorServiceIds = new Set();
  const sectorProviderIdsFromServices = new Set();

  if (cleanSector) {
    const lowerSec = cleanSector.toLowerCase();
    const matchedCat = categories.find(
      (c) =>
        String(c._id) === cleanSector ||
        (c.name || '').toLowerCase() === lowerSec ||
        (c.slug || '').toLowerCase() === lowerSec
    );
    if (matchedCat) {
      sectorKeywords = [
        matchedCat.name.toLowerCase(),
        ...(Array.isArray(matchedCat.equipmentTags)
          ? matchedCat.equipmentTags.map((t) => String(t).toLowerCase())
          : []),
      ].filter(Boolean);
    } else {
      sectorKeywords = [lowerSec];
    }

    services.forEach((srv) => {
      const catMatch = matchedCat && String(srv.category) === String(matchedCat._id);
      const textMatch = sectorKeywords.some(
        (kw) =>
          (srv.title || '').toLowerCase().includes(kw) ||
          (srv.machineryType || '').toLowerCase().includes(kw)
      );
      if (catMatch || textMatch) {
        sectorServiceIds.add(String(srv._id));
        if (srv.providerId) sectorProviderIdsFromServices.add(String(srv.providerId));
      }
    });
  }

  // Precompute farmer coordinates in matched text district/village so local providers can also match by proximity
  const matchedDistrictFarmerCoords = [];
  if (cleanDistrict || cleanVillage) {
    farmerProfiles.forEach((fp) => {
      const dMatch =
        !cleanDistrict ||
        (fp.district || '').toLowerCase().includes(cleanDistrict) ||
        (fp.state || '').toLowerCase().includes(cleanDistrict);
      const vMatch =
        !cleanVillage ||
        (fp.village || '').toLowerCase().includes(cleanVillage) ||
        (fp.tehsilBlock || '').toLowerCase().includes(cleanVillage);
      if (dMatch && vMatch && Array.isArray(fp.location?.coordinates) && fp.location.coordinates.length >= 2) {
        matchedDistrictFarmerCoords.push([fp.location.coordinates[1], fp.location.coordinates[0]]);
      }
    });
  }

  const providerDistrictBookings = new Set();
  const farmerEngagedInSector = new Set();

  bookings.forEach((b) => {
    if ((cleanDistrict || cleanVillage) && b.providerId) {
      const bDist = (b.parcelDetails?.district || '').toLowerCase();
      const bVil = (b.parcelDetails?.village || '').toLowerCase();
      const bTeh = (b.parcelDetails?.tehsil || '').toLowerCase();
      const dOk = !cleanDistrict || bDist.includes(cleanDistrict);
      const vOk = !cleanVillage || bVil.includes(cleanVillage) || bTeh.includes(cleanVillage);
      if (dOk && vOk) {
        providerDistrictBookings.add(String(b.providerId));
      }
    }
    if (cleanSector && b.farmerId) {
      const srvMatch = b.serviceId && sectorServiceIds.has(String(b.serviceId));
      const cropMatch = sectorKeywords.some((kw) =>
        (b.parcelDetails?.cropType || '').toLowerCase().includes(kw)
      );
      if (srvMatch || cropMatch) {
        farmerEngagedInSector.add(String(b.farmerId));
      }
    }
  });

  // Track matched farmer IDs so agents whose referred farmers match geo/sector can also be matched cleanly
  const matchedFarmerIds = new Set();

  const matchesFarmer = (uId) => {
    const fp = farmerMap.get(uId);
    if (!fp) return false;

    if (cleanDistrict) {
      const distOk =
        (fp.district || '').toLowerCase().includes(cleanDistrict) ||
        (fp.state || '').toLowerCase().includes(cleanDistrict);
      if (!distOk) return false;
    }
    if (cleanVillage) {
      const vilOk =
        (fp.village || '').toLowerCase().includes(cleanVillage) ||
        (fp.tehsilBlock || '').toLowerCase().includes(cleanVillage);
      if (!vilOk) return false;
    }
    if (hasGeoFilter) {
      const coordsList = [];
      if (Array.isArray(fp.location?.coordinates) && fp.location.coordinates.length >= 2) {
        coordsList.push([fp.location.coordinates[1], fp.location.coordinates[0]]);
      }
      (fp.parcels || []).forEach((prc) => {
        if (Array.isArray(prc.coordinates?.coordinates) && prc.coordinates.coordinates.length >= 2) {
          coordsList.push([prc.coordinates.coordinates[1], prc.coordinates.coordinates[0]]);
        }
      });
      const withinRadius = coordsList.some(
        ([fLat, fLng]) => haversineDistanceKm(centerLat, centerLng, fLat, fLng) <= effectiveRadiusKm
      );
      const addressFallback =
        cleanAddress &&
        ((fp.village && cleanAddress.includes(fp.village.toLowerCase())) ||
          (fp.district && cleanAddress.includes(fp.district.toLowerCase())));
      if (!withinRadius && !addressFallback) return false;
    }
    if (cleanSector && farmerSectorMode === 'engaged') {
      if (!farmerEngagedInSector.has(uId)) return false;
    }

    matchedFarmerIds.add(uId);
    return true;
  };

  // Pre-evaluate farmers if agents are included
  if (activeRoles.includes('agent')) {
    farmerProfiles.forEach((fp) => {
      matchesFarmer(String(fp.userId));
    });
  }

  const matchesProvider = (uId) => {
    const pp = providerMap.get(uId);
    if (!pp) return false;

    if (cleanDistrict || cleanVillage) {
      let locOk = providerDistrictBookings.has(uId);
      if (!locOk && Array.isArray(pp.baseDepotLocation?.coordinates) && pp.baseDepotLocation.coordinates.length >= 2) {
        const [pLng, pLat] = pp.baseDepotLocation.coordinates;
        const provRad = Number(pp.coverageRadiusKm) || 35;
        locOk = matchedDistrictFarmerCoords.some(
          ([fLat, fLng]) => haversineDistanceKm(pLat, pLng, fLat, fLng) <= provRad
        );
      }
      if (!locOk) return false;
    }

    if (hasGeoFilter) {
      if (!Array.isArray(pp.baseDepotLocation?.coordinates) || pp.baseDepotLocation.coordinates.length < 2) {
        return false;
      }
      const [pLng, pLat] = pp.baseDepotLocation.coordinates;
      if (haversineDistanceKm(centerLat, centerLng, pLat, pLng) > effectiveRadiusKm) {
        return false;
      }
    }

    if (cleanSector) {
      if (sectorProviderIdsFromServices.has(uId)) return true;
      const haystack = [
        pp.primaryCategory || '',
        ...(pp.serviceCategories || []),
        ...(pp.serviceTags || []),
        ...(pp.machineryFleet || []).map((m) => `${m.machineryType || ''} ${m.model || ''}`),
      ]
        .join(' ')
        .toLowerCase();
      const secOk = sectorKeywords.some((kw) => haystack.includes(kw));
      if (!secOk) return false;
    }

    return true;
  };

  const matchesAgent = (uId) => {
    const ap = agentMap.get(uId);
    const clusters = ap?.coverageClusters || [];

    if (cleanDistrict) {
      const distOk = clusters.some((c) => (c.district || '').toLowerCase().includes(cleanDistrict));
      if (!distOk) return false;
    }
    if (cleanVillage) {
      const vilOk = clusters.some(
        (c) =>
          (c.villageName || '').toLowerCase().includes(cleanVillage) ||
          (c.tehsil || '').toLowerCase().includes(cleanVillage)
      );
      if (!vilOk) return false;
    }
    if (hasGeoFilter) {
      const addressClusterMatch =
        cleanAddress &&
        clusters.some(
          (c) =>
            (c.villageName && cleanAddress.includes(c.villageName.toLowerCase())) ||
            (c.district && cleanAddress.includes(c.district.toLowerCase()))
        );
      const hasReferredInsideRadius = farmerProfiles.some(
        (fp) =>
          fp.referredByAgentId &&
          String(fp.referredByAgentId) === uId &&
          matchedFarmerIds.has(String(fp.userId))
      );
      if (!addressClusterMatch && !hasReferredInsideRadius) return false;
    }
    if (cleanSector && farmerSectorMode === 'engaged') {
      const hasSectorFarmer = farmerProfiles.some(
        (fp) =>
          fp.referredByAgentId &&
          String(fp.referredByAgentId) === uId &&
          farmerEngagedInSector.has(String(fp.userId))
      );
      if (!hasSectorFarmer) return false;
    }

    return true;
  };

  return users.filter((u) => {
    const uId = String(u._id);
    if (u.role === 'farmer') return matchesFarmer(uId);
    if (u.role === 'provider') return matchesProvider(uId);
    if (u.role === 'agent') return matchesAgent(uId);
    return false;
  });
};

const previewAdminNotificationRecipients = async (req, res, next) => {
  try {
    const recipients = await resolveSegmentRecipients(req.body || {});
    const breakdown = {
      farmers: recipients.filter((u) => u.role === 'farmer').length,
      providers: recipients.filter((u) => u.role === 'provider').length,
      agents: recipients.filter((u) => u.role === 'agent').length,
    };
    res.status(200).json({
      success: true,
      total: recipients.length,
      breakdown,
    });
  } catch (error) {
    next(error);
  }
};

const sendAdminNotification = async (req, res, next) => {
  try {
    const {
      targetType,
      targetRole,
      roles,
      userId,
      district,
      village,
      locationAddress,
      lat,
      lng,
      radiusKm,
      sector,
      sectorLabel,
      farmerSectorMode,
      notificationType = 'system_alert',
      title,
      body,
      extraData = {},
    } = req.body;

    if (!title || !body) {
      return res.status(400).json({ success: false, message: 'Notification title and body are required.' });
    }

    const { sendPushToTokens } = require('../services/fcmService');
    const Notification = require('../models/Notification');
    const User = require('../models/User');

    const validNotifType = ['system_alert', 'weather_alert', 'dispatch_alert'].includes(notificationType)
      ? notificationType
      : 'system_alert';

    let recipientUsers = [];
    let dispatchType = '';
    let segmentMeta = null;

    if (targetType === 'individual') {
      if (!userId) {
        return res.status(400).json({ success: false, message: 'User ID is required for individual notification.' });
      }
      const targetUser = await User.findById(userId);
      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'Target user not found.' });
      }
      recipientUsers = [targetUser];
      dispatchType = `individual (${targetUser.name} - ${targetUser.role})`;
    } else if (targetType === 'segment') {
      recipientUsers = await resolveSegmentRecipients({
        roles,
        district,
        village,
        locationAddress,
        lat,
        lng,
        radiusKm,
        sector,
        farmerSectorMode,
      });
      if (recipientUsers.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'No active users matched the selected location and sector filters.',
        });
      }
      const locParts = [
        village && village !== 'all' ? village : null,
        district && district !== 'all' ? district : null,
        locationAddress ? `${locationAddress} (${radiusKm || 25}km)` : null,
      ].filter(Boolean);
      const secPart = sector && sector !== 'all' ? `Sector: ${sectorLabel || sector}` : 'All Sectors';
      segmentMeta = {
        roles: Array.isArray(roles) ? roles : ['farmer', 'provider', 'agent'],
        district: district && district !== 'all' ? district : '',
        village: village && village !== 'all' ? village : '',
        locationAddress: locationAddress || '',
        radiusKm: locationAddress ? Number(radiusKm) || 25 : null,
        sector: sector && sector !== 'all' ? sectorLabel || sector : '',
      };
      dispatchType = `segment [${locParts.length > 0 ? locParts.join(', ') : 'All Locations'} • ${secPart}] (${recipientUsers.length} users)`;
    } else if (targetType === 'role') {
      if (!['farmer', 'agent', 'provider'].includes(targetRole)) {
        return res.status(400).json({ success: false, message: 'Valid target role required: farmer, agent, or provider.' });
      }
      recipientUsers = await User.find({ role: targetRole, status: { $ne: 'suspended' } });
      dispatchType = `role: ${targetRole} (${recipientUsers.length} users)`;
    } else if (targetType === 'all') {
      recipientUsers = await User.find({ role: { $in: ['farmer', 'agent', 'provider'] }, status: { $ne: 'suspended' } });
      dispatchType = `all broadcast (${recipientUsers.length} users)`;
    } else {
      return res.status(400).json({ success: false, message: 'Invalid targetType. Choose: segment, individual, role, or all.' });
    }

    const broadcastId = `bcast_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;

    // 1. Create in-app notification records for all recipients in DB
    const notificationDocs = recipientUsers.map((u) => ({
      recipientId: u._id,
      recipientRole: u.role,
      title,
      body,
      type: validNotifType,
      data: {
        ...extraData,
        sender: 'Admin Console',
        broadcastId,
        recipientsCount: recipientUsers.length,
        ...(segmentMeta ? { segment: segmentMeta } : {}),
      },
      isRead: false,
    }));

    if (notificationDocs.length > 0) {
      const inserted = await Notification.insertMany(notificationDocs);
      inserted.forEach((doc) => {
        emitToUser(String(doc.recipientId), 'notification', doc);
      });
    }

    // 2. Collect all active FCM tokens
    const allTokens = [];
    recipientUsers.forEach((u) => {
      if (u.fcmTokens && Array.isArray(u.fcmTokens)) {
        u.fcmTokens.forEach((t) => {
          if (t.token) allTokens.push(t.token);
        });
      }
    });

    const uniqueTokens = [...new Set(allTokens)];
    let pushResult = { success: true, count: uniqueTokens.length };

    // 3. Dispatch multicast push via FCM
    if (uniqueTokens.length > 0) {
      pushResult = await sendPushToTokens({
        tokens: uniqueTokens,
        title,
        body,
        data: {
          type: validNotifType,
          ...extraData,
          ...(segmentMeta ? { segment: JSON.stringify(segmentMeta) } : {}),
        },
      });
    }

    // Log action to audit log
    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'NOTIFICATION_BROADCAST',
      targetType: targetType === 'individual' && ['farmer', 'agent', 'provider'].includes(recipientUsers[0]?.role)
        ? recipientUsers[0].role
        : 'system',
      targetId: targetType === 'individual' && userId ? userId : req.user._id,
      details: {
        dispatchType,
        title,
        recipientsCount: recipientUsers.length,
        devicesPushed: uniqueTokens.length,
      },
    });

    res.status(200).json({
      success: true,
      message: `Notification successfully sent to ${dispatchType}!`,
      stats: {
        recipientsCount: recipientUsers.length,
        devicesPushed: uniqueTokens.length,
        pushResult,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Get Notification Dispatch History & Stats for Admin Panel
 */
const getAdminNotificationHistory = async (req, res, next) => {
  try {
    const Notification = require('../models/Notification');
    const rawDocs = await Notification.find({
      $or: [{ 'data.sender': 'Admin Console' }, { type: 'system_alert' }],
    })
      .populate('recipientId', 'name phone role')
      .sort({ createdAt: -1 })
      .limit(120);

    // Deduplicate multi-recipient broadcasts by broadcastId while keeping legacy entries intact
    const seenBroadcasts = new Set();
    const recentNotifications = [];
    for (const doc of rawDocs) {
      const bId = doc.data?.broadcastId;
      if (bId) {
        if (seenBroadcasts.has(bId)) continue;
        seenBroadcasts.add(bId);
      }
      recentNotifications.push(doc);
      if (recentNotifications.length >= 30) break;
    }

    const totalSent = await Notification.countDocuments({
      $or: [{ 'data.sender': 'Admin Console' }, { type: 'system_alert' }],
    });

    res.status(200).json({
      success: true,
      totalSent,
      notifications: recentNotifications,
    });
  } catch (error) {
    next(error);
  }
};

// 28. Referral Analytics & Attribution Engine
const getReferralAnalytics = async (req, res, next) => {
  try {
    const { agentId, status, search } = req.query;

    // 1. Fetch all agents with their profiles
    const agentUsers = await User.find({ role: 'agent' }).select('name phone email status createdAt');
    const agentProfiles = await AgentProfile.find().populate('userId', 'name phone email status');

    const agentMap = new Map();
    agentUsers.forEach((a) => {
      agentMap.set(a._id.toString(), {
        _id: a._id,
        name: a.name,
        phone: a.phone,
        email: a.email,
        status: a.status,
        agentCode: '',
        assignedDistrict: '',
        assignedVillages: [],
      });
    });

    agentProfiles.forEach((ap) => {
      const uId = ap.userId?._id?.toString() || ap.userId?.toString();
      if (uId && agentMap.has(uId)) {
        const item = agentMap.get(uId);
        item.agentCode = ap.agentCode || '';
        item.assignedDistrict = ap.assignedDistrict || '';
        item.assignedVillages = ap.assignedVillages || [];
        item.profileId = ap._id;
      }
    });

    // 2. Query all farmers with referredByAgentId != null
    let farmerQuery = { referredByAgentId: { $ne: null } };
    if (agentId && agentId !== 'all') {
      farmerQuery.referredByAgentId = agentId;
    }

    const referredFarmerProfiles = await FarmerProfile.find(farmerQuery)
      .populate('userId', 'name phone email status createdAt')
      .populate('referredByAgentId', 'name phone email')
      .sort({ createdAt: -1 });

    let filteredProfiles = referredFarmerProfiles.filter((p) => p.userId);

    if (status && status !== 'all') {
      filteredProfiles = filteredProfiles.filter((p) => {
        if (status === 'pending') return p.userId.status === 'pending_verification' || p.kycStatus === 'pending';
        if (status === 'active') return p.userId.status === 'active' || p.kycStatus === 'approved';
        if (status === 'rejected') return p.userId.status === 'rejected' || p.kycStatus === 'rejected';
        return true;
      });
    }

    if (search && search.trim()) {
      const s = search.toLowerCase().trim();
      filteredProfiles = filteredProfiles.filter((p) => {
        const fName = (p.userId.name || '').toLowerCase();
        const fPhone = (p.userId.phone || '').toLowerCase();
        const aName = (p.referredByAgentId?.name || '').toLowerCase();
        const aPhone = (p.referredByAgentId?.phone || '').toLowerCase();
        const village = (p.village || '').toLowerCase();
        const district = (p.district || '').toLowerCase();
        return (
          fName.includes(s) ||
          fPhone.includes(s) ||
          aName.includes(s) ||
          aPhone.includes(s) ||
          village.includes(s) ||
          district.includes(s)
        );
      });
    }

    // 3. Compute High-Level KPIs
    const allReferred = referredFarmerProfiles.filter((p) => p.userId);
    const totalReferrals = allReferred.length;
    const pendingApprovals = allReferred.filter(
      (p) => p.userId.status === 'pending_verification' || p.kycStatus === 'pending'
    ).length;
    const activeApproved = allReferred.filter(
      (p) => p.userId.status === 'active' || p.kycStatus === 'approved'
    ).length;
    const rejectedCount = allReferred.filter(
      (p) => p.userId.status === 'rejected' || p.kycStatus === 'rejected'
    ).length;

    // Total commissions & bookings
    const commissionQuery = agentId && agentId !== 'all' ? { agentId } : {};
    const commissionRecords = await CommissionRecord.find(commissionQuery);
    const totalCommissionsEarned = commissionRecords.reduce((acc, c) => acc + (c.commissionAmount || 0), 0);
    const totalCommissionsVested = commissionRecords
      .filter((c) => c.status === 'vested')
      .reduce((acc, c) => acc + (c.commissionAmount || 0), 0);

    const referredFarmerUserIds = allReferred.map((p) => p.userId._id);
    const bookings = await Booking.find({ farmerId: { $in: referredFarmerUserIds } });
    const totalBookingGMV = bookings.reduce((acc, b) => acc + (b.pricing?.totalAmount || 0), 0);
    const totalBookingsCount = bookings.length;

    // 4. Compute Agent Performance Leaderboard
    const agentStats = [];
    agentMap.forEach((agent) => {
      if (agentId && agentId !== 'all' && agent._id.toString() !== agentId.toString()) {
        return;
      }
      const agentFarmers = allReferred.filter(
        (p) => p.referredByAgentId?._id?.toString() === agent._id.toString()
      );
      const approvedCount = agentFarmers.filter(
        (p) => p.userId.status === 'active' || p.kycStatus === 'approved'
      ).length;
      const pendingCount = agentFarmers.filter(
        (p) => p.userId.status === 'pending_verification' || p.kycStatus === 'pending'
      ).length;

      const farmerIds = agentFarmers.map((p) => p.userId._id.toString());
      const agentBookings = bookings.filter((b) => farmerIds.includes(b.farmerId.toString()));
      const gmv = agentBookings.reduce((acc, b) => acc + (b.pricing?.totalAmount || 0), 0);

      const agentComms = commissionRecords.filter((c) => c.agentId.toString() === agent._id.toString());
      const commEarned = agentComms.reduce((acc, c) => acc + (c.commissionAmount || 0), 0);

      agentStats.push({
        agentId: agent._id,
        name: agent.name,
        phone: agent.phone,
        agentCode: agent.agentCode || 'AG-N/A',
        district: agent.assignedDistrict || 'N/A',
        totalReferrals: agentFarmers.length,
        approvedReferrals: approvedCount,
        pendingReferrals: pendingCount,
        totalBookings: agentBookings.length,
        totalRevenue: gmv,
        commissionsEarned: commEarned,
      });
    });

    agentStats.sort((a, b) => b.totalReferrals - a.totalReferrals);

    // 5. Format Individual Referrals List
    const referrals = filteredProfiles.map((p) => {
      const u = p.userId;
      const a = p.referredByAgentId;
      const fBookings = bookings.filter((b) => b.farmerId.toString() === u._id.toString());
      const spend = fBookings.reduce((acc, b) => acc + (b.pricing?.totalAmount || 0), 0);

      return {
        farmerId: u._id,
        name: u.name,
        phone: u.phone,
        status: u.status,
        kycStatus: p.kycStatus || 'pending',
        farmName: p.farmName || `${u.name}'s Farm`,
        village: p.village || 'N/A',
        district: p.district || 'N/A',
        totalLandSize: p.totalLandSize || 5,
        landUnit: p.landUnit || 'acres',
        referralCodeUsed: p.referralCodeUsed || '',
        onboardedAt: u.createdAt,
        agent: a
          ? {
              agentId: a._id,
              name: a.name,
              phone: a.phone,
              agentCode: agentMap.get(a._id.toString())?.agentCode || p.referralCodeUsed || 'AG-N/A',
            }
          : null,
        totalBookings: fBookings.length,
        totalSpent: spend,
      };
    });

    res.status(200).json({
      success: true,
      summary: {
        totalReferrals,
        pendingApprovals,
        activeApproved,
        rejectedCount,
        totalBookingsCount,
        totalBookingGMV,
        totalCommissionsEarned,
        totalCommissionsVested,
      },
      agentStats,
      referrals,
      agents: Array.from(agentMap.values()),
    });
  } catch (error) {
    next(error);
  }
};

const ROLE_ANALYTICS_RANGE_DAYS = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  all: null,
};

const summarizeRoleAccountStatus = (users = []) => {
  let active = 0;
  let pending = 0;
  let suspendedOrRejected = 0;

  users.forEach((u) => {
    if (u.status === 'active') active += 1;
    else if (u.status === 'pending_verification' || u.status === 'pending') pending += 1;
    else suspendedOrRejected += 1;
  });

  return {
    total: users.length,
    active,
    pending,
    suspendedOrRejected,
  };
};

const buildMonthlyRoleSeries = (farmerUsers, agentUsers, providerUsers, allBookings) => {
  const now = new Date();
  const buckets = [];
  const bucketMap = new Map();
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  for (let offset = 5; offset >= 0; offset -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const entry = {
      key,
      label: `${monthNames[d.getMonth()]} '${String(d.getFullYear()).slice(-2)}`,
      farmers: 0,
      agents: 0,
      providers: 0,
      bookings: 0,
      gmv: 0,
    };
    buckets.push(entry);
    bucketMap.set(key, entry);
  }

  const getKey = (dt) => {
    if (!dt) return null;
    const d = new Date(dt);
    if (Number.isNaN(d.getTime())) return null;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  };

  farmerUsers.forEach((u) => {
    const b = bucketMap.get(getKey(u.createdAt));
    if (b) b.farmers += 1;
  });
  agentUsers.forEach((u) => {
    const b = bucketMap.get(getKey(u.createdAt));
    if (b) b.agents += 1;
  });
  providerUsers.forEach((u) => {
    const b = bucketMap.get(getKey(u.createdAt));
    if (b) b.providers += 1;
  });
  allBookings.forEach((bk) => {
    const b = bucketMap.get(getKey(bk.createdAt));
    if (b) {
      b.bookings += 1;
      if (bk.status !== 'cancelled' && bk.status !== 'rejected') {
        b.gmv += bk.pricing?.totalAmount || 0;
      }
    }
  });

  return buckets;
};

// Cross-Role Analytics (Farmers, Field Agents, Service Providers)
const getRoleAnalytics = async (req, res, next) => {
  try {
    const rangeKey = ROLE_ANALYTICS_RANGE_DAYS[req.query.range] !== undefined ? req.query.range : '30d';
    const rangeDays = ROLE_ANALYTICS_RANGE_DAYS[rangeKey];
    const cutoffDate = rangeDays ? new Date(Date.now() - rangeDays * 24 * 60 * 60 * 1000) : null;
    const isInRange = (dt) => !cutoffDate || (dt && new Date(dt) >= cutoffDate);

    const [
      allUsers,
      farmerProfiles,
      agentProfiles,
      providerProfiles,
      allBookings,
      commissionRecords,
      payoutRequests,
      wallets,
      soilReports,
    ] = await Promise.all([
      User.find({ role: { $in: ['farmer', 'agent', 'provider'] } })
        .select('name phone email role status createdAt')
        .lean(),
      FarmerProfile.find()
        .select('userId farmName totalLandSize landUnit village district kycStatus referredByAgentId createdAt')
        .lean(),
      AgentProfile.find()
        .select('userId agentCode kycStatus coverageClusters totalReferredFarmers activeFarmersCount createdAt')
        .lean(),
      ProviderProfile.find()
        .select('userId contractorId enterpriseName primaryCategory serviceCategories isOnline coverageRadiusKm machineryFleet metrics kycStatus createdAt')
        .lean(),
      Booking.find()
        .select('farmerId providerId agentId status pricing payment completionSignoff rejections parcelDetails createdAt')
        .lean(),
      CommissionRecord.find().select('agentId farmerId bookingId commissionAmount status createdAt').lean(),
      PayoutRequest.find().select('userId userRole amount status createdAt').lean(),
      Wallet.find().select('userId balance pendingBalance vestedBalance totalEarned').lean(),
      SoilReport.find().select('farmerId createdAt').lean(),
    ]);

    const farmerUsers = allUsers.filter((u) => u.role === 'farmer');
    const agentUsers = allUsers.filter((u) => u.role === 'agent');
    const providerUsers = allUsers.filter((u) => u.role === 'provider');

    const walletMap = new Map(wallets.map((w) => [w.userId.toString(), w]));
    const farmerProfileMap = new Map(farmerProfiles.map((p) => [p.userId.toString(), p]));
    const agentProfileMap = new Map(agentProfiles.map((p) => [p.userId.toString(), p]));
    const providerProfileMap = new Map(providerProfiles.map((p) => [p.userId.toString(), p]));

    const rangedBookings = allBookings.filter((b) => isInRange(b.createdAt));
    const rangedCommissions = commissionRecords.filter((c) => isInRange(c.createdAt));
    const rangedPayouts = payoutRequests.filter((p) => isInRange(p.createdAt));
    const rangedSoilReports = soilReports.filter((r) => isInRange(r.createdAt));

    // --- 1. Cross-Role Overview ---
    const farmerAccountStats = summarizeRoleAccountStatus(farmerUsers);
    const agentAccountStats = summarizeRoleAccountStatus(agentUsers);
    const providerAccountStats = summarizeRoleAccountStatus(providerUsers);

    const newFarmersInRange = farmerUsers.filter((u) => isInRange(u.createdAt)).length;
    const newAgentsInRange = agentUsers.filter((u) => isInRange(u.createdAt)).length;
    const newProvidersInRange = providerUsers.filter((u) => isInRange(u.createdAt)).length;

    const completedRangedBookings = rangedBookings.filter((b) => b.status === 'completed');
    const totalGmvInRange = completedRangedBookings.reduce((sum, b) => sum + (b.pricing?.totalAmount || 0), 0);
    const providerPayoutsGenerated = completedRangedBookings.reduce(
      (sum, b) => sum + (b.pricing?.providerPayoutAmount || 0),
      0
    );
    const agentCommissionsGenerated = rangedCommissions.reduce((sum, c) => sum + (c.commissionAmount || 0), 0);
    const explicitPlatformFee = completedRangedBookings.reduce((sum, b) => sum + (b.pricing?.platformFee || 0), 0);
    const platformFeeInRange = Math.max(
      explicitPlatformFee,
      Math.max(0, totalGmvInRange - providerPayoutsGenerated - agentCommissionsGenerated)
    );

    const monthlySeries = buildMonthlyRoleSeries(farmerUsers, agentUsers, providerUsers, allBookings);

    // --- 2. Farmer Role Analytics ---
    let totalLandAcres = 0;
    let referredFarmersCount = 0;
    let directFarmersCount = 0;
    const districtCounter = new Map();

    farmerUsers.forEach((u) => {
      const p = farmerProfileMap.get(u._id.toString());
      if (!p) return;
      const land = Number(p.totalLandSize) || 0;
      totalLandAcres += land;
      if (p.referredByAgentId) referredFarmersCount += 1;
      else directFarmersCount += 1;

      const dist = (p.district || '').trim() || 'Unspecified';
      const prev = districtCounter.get(dist) || { district: dist, farmers: 0, acres: 0, bookings: 0 };
      prev.farmers += 1;
      prev.acres += land;
      districtCounter.set(dist, prev);
    });

    const farmerBookingAgg = new Map();
    const paymentMethodMap = new Map();

    rangedBookings.forEach((b) => {
      const fId = b.farmerId?.toString();
      if (fId) {
        const cur = farmerBookingAgg.get(fId) || { total: 0, completed: 0, spent: 0 };
        cur.total += 1;
        if (b.status === 'completed') {
          cur.completed += 1;
          cur.spent += b.pricing?.totalAmount || 0;
        }
        farmerBookingAgg.set(fId, cur);

        const fp = farmerProfileMap.get(fId);
        const dist = (fp?.district || b.parcelDetails?.district || '').trim() || 'Unspecified';
        if (districtCounter.has(dist)) {
          districtCounter.get(dist).bookings += 1;
        }
      }

      const method = b.payment?.method || 'upi';
      const pm = paymentMethodMap.get(method) || { method, count: 0, amount: 0 };
      pm.count += 1;
      pm.amount += b.pricing?.totalAmount || 0;
      paymentMethodMap.set(method, pm);
    });

    let farmersWithBookings = 0;
    let repeatFarmersCount = 0;
    farmerBookingAgg.forEach((stat) => {
      if (stat.total >= 1) farmersWithBookings += 1;
      if (stat.total >= 2) repeatFarmersCount += 1;
    });

    const totalFarmerWalletBalance = farmerUsers.reduce(
      (sum, u) => sum + (walletMap.get(u._id.toString())?.balance || 0),
      0
    );

    const farmerLeaderboard = farmerUsers
      .map((u) => {
        const p = farmerProfileMap.get(u._id.toString());
        const w = walletMap.get(u._id.toString());
        const stats = farmerBookingAgg.get(u._id.toString()) || { total: 0, completed: 0, spent: 0 };
        return {
          _id: u._id,
          name: u.name,
          phone: u.phone,
          status: u.status,
          kycStatus: p?.kycStatus || 'pending',
          district: p?.district || 'N/A',
          village: p?.village || 'N/A',
          totalLandSize: p?.totalLandSize || 0,
          landUnit: p?.landUnit || 'acres',
          isReferred: Boolean(p?.referredByAgentId),
          bookingsCount: stats.total,
          completedBookings: stats.completed,
          totalSpent: stats.spent,
          walletBalance: w?.balance || 0,
        };
      })
      .sort((a, b) => b.totalSpent - a.totalSpent || b.bookingsCount - a.bookingsCount)
      .slice(0, 10);

    // --- 3. Field Agent Role Analytics ---
    let totalClusters = 0;
    let visitedClusters = 0;
    agentProfiles.forEach((ap) => {
      const clusters = Array.isArray(ap.coverageClusters) ? ap.coverageClusters : [];
      totalClusters += clusters.length;
      visitedClusters += clusters.filter((c) => c.isVisited).length;
    });

    const referredProfilesAll = farmerProfiles.filter((p) => p.referredByAgentId);
    const referredApprovedCount = referredProfilesAll.filter((p) => p.kycStatus === 'approved').length;

    const farmersWhoBookedSet = new Set(allBookings.map((b) => b.farmerId?.toString()).filter(Boolean));
    const referredAndBookedCount = referredProfilesAll.filter((p) =>
      farmersWhoBookedSet.has(p.userId?.toString())
    ).length;

    const pendingCommissionsTotal = rangedCommissions
      .filter((c) => c.status === 'pending')
      .reduce((sum, c) => sum + (c.commissionAmount || 0), 0);
    const vestedCommissionsTotal = rangedCommissions
      .filter((c) => c.status === 'vested')
      .reduce((sum, c) => sum + (c.commissionAmount || 0), 0);

    const agentPayoutStats = rangedPayouts.filter((p) => p.userRole === 'agent');
    const agentPayoutsProcessed = agentPayoutStats
      .filter((p) => p.status === 'processed' || p.status === 'approved')
      .reduce((sum, p) => sum + (p.amount || 0), 0);
    const agentPayoutsPending = agentPayoutStats
      .filter((p) => p.status === 'pending')
      .reduce((sum, p) => sum + (p.amount || 0), 0);

    const agentLeaderboard = agentUsers
      .map((u) => {
        const p = agentProfileMap.get(u._id.toString());
        const w = walletMap.get(u._id.toString());
        const uId = u._id.toString();

        const agentFarmers = farmerProfiles.filter(
          (fp) => fp.referredByAgentId && fp.referredByAgentId.toString() === uId
        );
        const approvedReferrals = agentFarmers.filter((fp) => fp.kycStatus === 'approved').length;
        const farmerIdSet = new Set(agentFarmers.map((fp) => fp.userId.toString()));

        const agentBookings = rangedBookings.filter(
          (b) => farmerIdSet.has(b.farmerId?.toString()) || b.agentId?.toString() === uId
        );
        const generatedGmv = agentBookings
          .filter((b) => b.status === 'completed')
          .reduce((sum, b) => sum + (b.pricing?.totalAmount || 0), 0);

        const agentComms = rangedCommissions.filter((c) => c.agentId?.toString() === uId);
        const commissionEarned = agentComms.reduce((sum, c) => sum + (c.commissionAmount || 0), 0);

        return {
          _id: u._id,
          name: u.name,
          phone: u.phone,
          status: u.status,
          agentCode: p?.agentCode || 'N/A',
          kycStatus: p?.kycStatus || 'pending',
          clustersCount: Array.isArray(p?.coverageClusters) ? p.coverageClusters.length : 0,
          totalReferrals: Math.max(p?.totalReferredFarmers || 0, agentFarmers.length),
          approvedReferrals,
          generatedBookings: agentBookings.length,
          generatedGmv,
          commissionEarned,
          availableBalance: w?.balance || 0,
        };
      })
      .sort((a, b) => b.totalReferrals - a.totalReferrals || b.commissionEarned - a.commissionEarned)
      .slice(0, 10);

    // --- 4. Service Provider Role Analytics ---
    const onlineProvidersCount = providerProfiles.filter((p) => p.isOnline).length;
    let totalMachines = 0;
    let availableMachines = 0;
    const categoryStatsMap = new Map();

    providerUsers.forEach((u) => {
      const p = providerProfileMap.get(u._id.toString());
      if (!p) return;
      const fleet = Array.isArray(p.machineryFleet) ? p.machineryFleet : [];
      totalMachines += fleet.length;
      availableMachines += fleet.filter((m) => m.isAvailable !== false).length;

      const cat = (p.primaryCategory || '').trim() || 'General Mechanization';
      const cEntry = categoryStatsMap.get(cat) || { category: cat, providers: 0, machines: 0, completedJobs: 0, gmv: 0 };
      cEntry.providers += 1;
      cEntry.machines += fleet.length;
      categoryStatsMap.set(cat, cEntry);
    });

    const jobOutcomeCounts = {
      completed: 0,
      active: 0,
      pending: 0,
      cancelledOrRejected: 0,
    };
    const ratingDistribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let globalRatingSum = 0;
    let globalRatedCount = 0;

    const providerJobAgg = new Map();
    const providerRejectionsAgg = new Map();

    rangedBookings.forEach((b) => {
      if (b.status === 'completed') jobOutcomeCounts.completed += 1;
      else if (['assigned', 'in_progress', 'completion_pending'].includes(b.status)) jobOutcomeCounts.active += 1;
      else if (b.status === 'pending_broadcast') jobOutcomeCounts.pending += 1;
      else jobOutcomeCounts.cancelledOrRejected += 1;

      (b.rejections || []).forEach((r) => {
        const rProvId = r.providerId?.toString();
        if (rProvId) {
          providerRejectionsAgg.set(rProvId, (providerRejectionsAgg.get(rProvId) || 0) + 1);
        }
      });

      const pId = b.providerId?.toString();
      if (!pId) return;

      const agg = providerJobAgg.get(pId) || {
        total: 0,
        completed: 0,
        active: 0,
        cancelled: 0,
        earnings: 0,
        gmv: 0,
        ratingSum: 0,
        ratedCount: 0,
      };
      agg.total += 1;
      if (b.status === 'completed') {
        agg.completed += 1;
        agg.earnings += b.pricing?.providerPayoutAmount || b.pricing?.totalAmount || 0;
        agg.gmv += b.pricing?.totalAmount || 0;

        const pp = providerProfileMap.get(pId);
        const cat = (pp?.primaryCategory || '').trim() || 'General Mechanization';
        if (categoryStatsMap.has(cat)) {
          categoryStatsMap.get(cat).completedJobs += 1;
          categoryStatsMap.get(cat).gmv += b.pricing?.totalAmount || 0;
        }
      } else if (['assigned', 'in_progress', 'completion_pending'].includes(b.status)) {
        agg.active += 1;
      } else if (b.status === 'cancelled' || b.status === 'rejected') {
        agg.cancelled += 1;
      }

      const rating = b.completionSignoff?.farmerRating;
      if (typeof rating === 'number' && rating >= 1 && rating <= 5) {
        agg.ratingSum += rating;
        agg.ratedCount += 1;
        globalRatingSum += rating;
        globalRatedCount += 1;
        const rounded = Math.min(5, Math.max(1, Math.round(rating)));
        ratingDistribution[rounded] += 1;
      }

      providerJobAgg.set(pId, agg);
    });

    const providerPayoutStats = rangedPayouts.filter((p) => p.userRole === 'provider');
    const providerPayoutsProcessed = providerPayoutStats
      .filter((p) => p.status === 'processed' || p.status === 'approved')
      .reduce((sum, p) => sum + (p.amount || 0), 0);
    const providerPayoutsPending = providerPayoutStats
      .filter((p) => p.status === 'pending')
      .reduce((sum, p) => sum + (p.amount || 0), 0);

    const providerLeaderboard = providerUsers
      .map((u) => {
        const uId = u._id.toString();
        const p = providerProfileMap.get(uId);
        const w = walletMap.get(uId);
        const agg = providerJobAgg.get(uId) || {
          total: 0,
          completed: 0,
          active: 0,
          cancelled: 0,
          earnings: 0,
          gmv: 0,
          ratingSum: 0,
          ratedCount: 0,
        };
        const rejectedCount = providerRejectionsAgg.get(uId) || 0;
        const attempts = agg.total + rejectedCount;
        const acceptanceRate = attempts > 0 ? Math.round(((agg.total) / attempts) * 100) : null;
        const completionRate = agg.total > 0 ? Math.round((agg.completed / agg.total) * 100) : null;
        const avgRating = agg.ratedCount > 0 ? Number((agg.ratingSum / agg.ratedCount).toFixed(2)) : null;

        return {
          _id: u._id,
          name: u.name,
          enterpriseName: p?.enterpriseName || u.name,
          contractorId: p?.contractorId || 'N/A',
          primaryCategory: p?.primaryCategory || 'General',
          isOnline: Boolean(p?.isOnline),
          status: u.status,
          kycStatus: p?.kycStatus || 'pending',
          fleetSize: Array.isArray(p?.machineryFleet) ? p.machineryFleet.length : 0,
          totalJobs: agg.total,
          completedJobs: agg.completed,
          activeJobs: agg.active,
          acceptanceRate,
          completionRate,
          avgRating,
          totalReviews: agg.ratedCount,
          earnings: agg.earnings,
          availableBalance: w?.balance || 0,
        };
      })
      .sort((a, b) => b.completedJobs - a.completedJobs || b.earnings - a.earnings)
      .slice(0, 10);

    res.status(200).json({
      success: true,
      range: rangeKey,
      overview: {
        users: {
          totalAllRoles: allUsers.length,
          newInRange: newFarmersInRange + newAgentsInRange + newProvidersInRange,
          farmers: { ...farmerAccountStats, newInRange: newFarmersInRange },
          agents: { ...agentAccountStats, newInRange: newAgentsInRange },
          providers: {
            ...providerAccountStats,
            newInRange: newProvidersInRange,
            onlineNow: onlineProvidersCount,
          },
        },
        operations: {
          totalBookingsInRange: rangedBookings.length,
          completedBookingsInRange: completedRangedBookings.length,
          totalGmvInRange,
          platformFeeInRange,
          providerPayoutsGenerated,
          agentCommissionsGenerated,
          completionRate:
            rangedBookings.length > 0
              ? Math.round((completedRangedBookings.length / rangedBookings.length) * 100)
              : 0,
        },
        monthlySeries,
      },
      farmers: {
        summary: {
          ...farmerAccountStats,
          newInRange: newFarmersInRange,
          totalLandAcres: Number(totalLandAcres.toFixed(1)),
          avgLandAcres: farmerUsers.length > 0 ? Number((totalLandAcres / farmerUsers.length).toFixed(1)) : 0,
          referredCount: referredFarmersCount,
          directCount: directFarmersCount,
          referredSharePct:
            farmerUsers.length > 0 ? Math.round((referredFarmersCount / farmerUsers.length) * 100) : 0,
          totalBookings: rangedBookings.length,
          completedBookings: completedRangedBookings.length,
          farmersWithBookings,
          repeatFarmersCount,
          repeatRatePct:
            farmersWithBookings > 0 ? Math.round((repeatFarmersCount / farmersWithBookings) * 100) : 0,
          totalSpend: totalGmvInRange,
          avgSpendPerActiveFarmer:
            farmersWithBookings > 0 ? Math.round(totalGmvInRange / farmersWithBookings) : 0,
          totalWalletBalance: totalFarmerWalletBalance,
          soilReportsInRange: rangedSoilReports.length,
        },
        byDistrict: Array.from(districtCounter.values())
          .sort((a, b) => b.farmers - a.farmers || b.acres - a.acres)
          .slice(0, 8),
        paymentMethods: Array.from(paymentMethodMap.values()).sort((a, b) => b.count - a.count),
        leaderboard: farmerLeaderboard,
      },
      agents: {
        summary: {
          ...agentAccountStats,
          newInRange: newAgentsInRange,
          totalReferredFarmers: referredProfilesAll.length,
          approvedReferredFarmers: referredApprovedCount,
          bookedReferredFarmers: referredAndBookedCount,
          approvalConversionPct:
            referredProfilesAll.length > 0
              ? Math.round((referredApprovedCount / referredProfilesAll.length) * 100)
              : 0,
          bookingConversionPct:
            referredProfilesAll.length > 0
              ? Math.round((referredAndBookedCount / referredProfilesAll.length) * 100)
              : 0,
          totalClusters,
          visitedClusters,
          clusterVisitPct: totalClusters > 0 ? Math.round((visitedClusters / totalClusters) * 100) : 0,
          commissionsTotal: agentCommissionsGenerated,
          commissionsPending: pendingCommissionsTotal,
          commissionsVested: vestedCommissionsTotal,
          payoutsProcessed: agentPayoutsProcessed,
          payoutsPending: agentPayoutsPending,
        },
        funnel: [
          { stage: 'Farmers Referred', count: referredProfilesAll.length },
          { stage: 'KYC Approved', count: referredApprovedCount },
          { stage: 'Placed ≥1 Booking', count: referredAndBookedCount },
        ],
        leaderboard: agentLeaderboard,
      },
      providers: {
        summary: {
          ...providerAccountStats,
          newInRange: newProvidersInRange,
          onlineNow: onlineProvidersCount,
          onlineRatePct:
            providerAccountStats.active > 0
              ? Math.round((onlineProvidersCount / providerAccountStats.active) * 100)
              : 0,
          totalMachines,
          availableMachines,
          totalJobs: rangedBookings.filter((b) => b.providerId).length,
          completedJobs: jobOutcomeCounts.completed,
          activeJobs: jobOutcomeCounts.active,
          cancelledOrRejected: jobOutcomeCounts.cancelledOrRejected,
          avgRating: globalRatedCount > 0 ? Number((globalRatingSum / globalRatedCount).toFixed(2)) : null,
          totalReviews: globalRatedCount,
          totalProviderEarnings: providerPayoutsGenerated,
          payoutsProcessed: providerPayoutsProcessed,
          payoutsPending: providerPayoutsPending,
        },
        jobOutcomes: jobOutcomeCounts,
        ratingDistribution,
        byCategory: Array.from(categoryStatsMap.values()).sort(
          (a, b) => b.providers - a.providers || b.completedJobs - a.completedJobs
        ),
        leaderboard: providerLeaderboard,
      },
    });
  } catch (error) {
    next(error);
  }
};

const VALID_STAFF_PERMISSIONS = new Set([
  'dashboard',
  'verification',
  'farmers',
  'agents',
  'providers',
  'bookings',
  'finance',
  'catalog',
  'notifications',
  'settings',
  'staff_management',
  'audit_logs',
]);

const sanitizeStaffPermissions = (perms) => {
  if (!Array.isArray(perms)) return ['dashboard'];
  const cleaned = [...new Set(perms.map((p) => String(p).trim()).filter((p) => VALID_STAFF_PERMISSIONS.has(p)))];
  return cleaned.length > 0 ? cleaned : ['dashboard'];
};

// Staff & Access Roles Management
const getStaffList = async (req, res, next) => {
  try {
    const members = await User.find({ role: { $in: ['admin', 'staff'] } })
      .select('name email phone role staffRoleTitle accessPermissions status lastLoginAt createdAt')
      .sort({ role: 1, createdAt: -1 })
      .lean();

    res.status(200).json({
      success: true,
      count: members.length,
      staff: members,
    });
  } catch (error) {
    next(error);
  }
};

const createStaffMember = async (req, res, next) => {
  try {
    const {
      name,
      email,
      phone,
      password,
      staffRoleTitle = 'Operations Staff',
      accessPermissions = ['dashboard'],
    } = req.body;

    if (!name || !email || !phone || !password) {
      return res.status(400).json({
        success: false,
        message: 'Name, email, phone number, and initial password are required.',
      });
    }
    if (String(password).length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 6 characters.',
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanPhone = phone.trim().startsWith('+91')
      ? phone.trim()
      : `+91${phone.trim().replace(/^0+/, '')}`;

    const existing = await User.findOne({
      $or: [{ email: cleanEmail }, { phone: cleanPhone }],
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: `A user with that email (${cleanEmail}) or phone (${cleanPhone}) already exists.`,
      });
    }

    const permissions = sanitizeStaffPermissions(accessPermissions);

    const staffUser = await User.create({
      name: name.trim(),
      email: cleanEmail,
      phone: cleanPhone,
      password,
      role: 'staff',
      staffRoleTitle: String(staffRoleTitle || 'Operations Staff').trim(),
      accessPermissions: permissions,
      status: 'active',
    });

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email || '',
      action: 'STAFF_CREATED',
      targetType: 'staff',
      targetId: staffUser._id,
      details: {
        staffName: staffUser.name,
        staffEmail: staffUser.email,
        staffPhone: staffUser.phone,
        staffRoleTitle: staffUser.staffRoleTitle,
        accessPermissions: permissions,
      },
      ipAddress: req.ip || '',
    });

    res.status(201).json({
      success: true,
      message: `Staff member "${staffUser.name}" created with ${permissions.length} module permission(s).`,
      staffMember: {
        _id: staffUser._id,
        name: staffUser.name,
        email: staffUser.email,
        phone: staffUser.phone,
        role: staffUser.role,
        staffRoleTitle: staffUser.staffRoleTitle,
        accessPermissions: staffUser.accessPermissions,
        status: staffUser.status,
        createdAt: staffUser.createdAt,
      },
    });
  } catch (error) {
    next(error);
  }
};

const updateStaffMember = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, email, phone, password, staffRoleTitle, accessPermissions, status } = req.body;

    const target = await User.findById(id).select('+password');
    if (!target || !['admin', 'staff'].includes(target.role)) {
      return res.status(404).json({ success: false, message: 'Staff member not found.' });
    }

    if (target.role === 'admin' && String(target._id) !== String(req.user._id) && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Only a Superadmin can modify another Superadmin account.',
      });
    }

    if (String(target._id) === String(req.user._id) && status === 'suspended') {
      return res.status(400).json({
        success: false,
        message: 'You cannot suspend your own currently logged-in account.',
      });
    }

    const beforeSnapshot = {
      name: target.name,
      email: target.email,
      staffRoleTitle: target.staffRoleTitle,
      accessPermissions: [...(target.accessPermissions || [])],
      status: target.status,
    };

    if (name) target.name = name.trim();
    if (email) target.email = email.trim().toLowerCase();
    if (phone) {
      target.phone = phone.trim().startsWith('+91')
        ? phone.trim()
        : `+91${phone.trim().replace(/^0+/, '')}`;
    }
    if (password && String(password).trim().length >= 6) {
      target.password = String(password).trim();
    }
    if (staffRoleTitle !== undefined) {
      target.staffRoleTitle = String(staffRoleTitle).trim();
    }
    if (target.role === 'staff' && accessPermissions !== undefined) {
      target.accessPermissions = sanitizeStaffPermissions(accessPermissions);
    }
    if (status && ['active', 'suspended'].includes(status)) {
      target.status = status;
    }

    await target.save();

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email || '',
      action: 'STAFF_UPDATED',
      targetType: 'staff',
      targetId: target._id,
      details: {
        staffName: target.name,
        staffEmail: target.email,
        before: beforeSnapshot,
        after: {
          name: target.name,
          email: target.email,
          staffRoleTitle: target.staffRoleTitle,
          accessPermissions: target.accessPermissions,
          status: target.status,
          passwordReset: Boolean(password && String(password).trim().length >= 6),
        },
      },
      ipAddress: req.ip || '',
    });

    res.status(200).json({
      success: true,
      message: `Updated "${target.name}" successfully.`,
      staffMember: {
        _id: target._id,
        name: target.name,
        email: target.email,
        phone: target.phone,
        role: target.role,
        staffRoleTitle: target.staffRoleTitle,
        accessPermissions: target.accessPermissions,
        status: target.status,
        lastLoginAt: target.lastLoginAt,
        createdAt: target.createdAt,
      },
    });
  } catch (error) {
    next(error);
  }
};

const deleteStaffMember = async (req, res, next) => {
  try {
    const { id } = req.params;
    const target = await User.findById(id);
    if (!target || target.role !== 'staff') {
      return res.status(404).json({
        success: false,
        message: 'Staff account not found (Superadmin accounts cannot be deleted).',
      });
    }
    if (String(target._id) === String(req.user._id)) {
      return res.status(400).json({
        success: false,
        message: 'You cannot delete your own account.',
      });
    }

    const removedMeta = {
      staffName: target.name,
      staffEmail: target.email,
      staffPhone: target.phone,
      staffRoleTitle: target.staffRoleTitle,
      accessPermissions: target.accessPermissions,
    };

    await User.findByIdAndDelete(id);

    await AuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email || '',
      action: 'STAFF_DELETED',
      targetType: 'staff',
      targetId: target._id,
      details: removedMeta,
      ipAddress: req.ip || '',
    });

    res.status(200).json({
      success: true,
      message: `Staff account "${removedMeta.staffName}" removed.`,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getStaffList,
  createStaffMember,
  updateStaffMember,
  deleteStaffMember,
  getRoleAnalytics,
  getReferralAnalytics,
  getRazorpaySettings,
  updateRazorpaySettings,
  getBookingConfig,
  updateBookingConfig,
  sendAdminNotification,
  previewAdminNotificationRecipients,
  getAdminNotificationHistory,
  getDashboardKpis,
  getVerificationQueue,
  getVerificationHistory,
  processVerification,
  getFarmersList,
  createFarmer,
  updateFarmer,
  addFarmerParcel,
  deleteFarmerParcel,
  creditFarmerWallet,
  creditAgentWallet,
  getFarmerDossier,
  getAgentsList,
  createAgent,
  updateAgent,
  getProvidersList,
  createProvider,
  updateProvider,
  toggleUserStatus,
  getAllBookings,
  assignBookingProvider,
  resolveBookingDispute,
  getPayoutRequests,
  processPayoutRequest,
  getAllTransactions,
  getCommissionRecords,
  createOrUpdateService,
  deleteService,
  reviewServiceApproval,
  createOrUpdateCategory,
  deleteCategory,
  getAuditLogs,
  triggerCommissionVesting,
  getAdminProfile,
  updateAdminProfile,
};
