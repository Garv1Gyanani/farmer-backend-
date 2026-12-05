const Booking = require('../models/Booking');
const Wallet = require('../models/Wallet');
const Transaction = require('../models/Transaction');
const ProviderProfile = require('../models/ProviderProfile');
const CommissionRecord = require('../models/CommissionRecord');
const SystemSetting = require('../models/SystemSetting');
const { emitToUser } = require('../socket/socketHandler');
const { initiateRefund } = require('./razorpayService');

/**
 * Credits the provider (and referring agent) once a booking is COMPLETED.
 *
 * Idempotent: the payment is first "claimed" with an atomic status change, so a repeated call, or
 * two concurrent calls, can never credit the same booking twice.
 */
const settleBooking = async (bookingId) => {
  const claimed = await Booking.findOneAndUpdate(
    { _id: bookingId, status: 'completed', 'payment.status': { $in: ['escrow_locked', 'paid_on_completion', 'pending'] } },
    { $set: { 'payment.status': 'settled' } },
    { new: true }
  );
  if (!claimed) return { settled: false };

  try {
    const booking = claimed;
    const providerId = booking.providerId;
    const acres = booking.completionSignoff?.acreageWorked || booking.parcelDetails.acreage;

    const setting = await SystemSetting.findOne({ key: 'booking_config' }).lean();
    const cfgProvComm = Number.isFinite(Number(setting?.value?.providerCommissionPercent))
      ? Math.min(100, Math.max(0, Number(setting.value.providerCommissionPercent)))
      : 15;
    const cfgAgentComm = Number.isFinite(Number(setting?.value?.agentCommissionPercent))
      ? Math.min(cfgProvComm, Math.max(0, Number(setting.value.agentCommissionPercent)))
      : Math.min(cfgProvComm, 10);

    const effectiveProvCommPct = Number.isFinite(Number(booking.pricing?.providerCommissionPercent))
      ? Number(booking.pricing.providerCommissionPercent)
      : cfgProvComm;
    const effectivePayoutRatio = Math.max(0, 100 - effectiveProvCommPct) / 100;

    const providerPayout =
      booking.pricing?.providerPayoutAmount !== undefined && booking.pricing?.providerPayoutAmount !== null
        ? booking.pricing.providerPayoutAmount
        : Math.round((booking.pricing?.totalAmount || 0) * effectivePayoutRatio);

    if (providerId) {
      const wallet = await Wallet.findOne({ userId: providerId });
      if (wallet) {
        wallet.balance += providerPayout;
        wallet.totalEarned += providerPayout;
        await wallet.save();
        await Transaction.create({
          walletId: wallet._id,
          userId: providerId,
          userRole: 'provider',
          type: 'credit',
          amount: providerPayout,
          balanceAfter: wallet.balance,
          status: 'completed',
          referenceType: 'booking',
          referenceId: booking._id,
          description: `Earnings for completed booking #${booking.bookingNumber}`,
        });
      }

      const profile = await ProviderProfile.findOne({ userId: providerId });
      if (profile) {
        profile.earnings.today += providerPayout;
        profile.earnings.weekly += providerPayout;
        profile.earnings.monthly += providerPayout;
        profile.earnings.totalAllTime += providerPayout;
        profile.metrics.jobsCompletedToday += 1;
        profile.metrics.acreageCoveredToday += acres;
        await profile.save();
      }
    }

    if (booking.agentId) {
      const effectiveAgentCommPct = Number.isFinite(Number(booking.pricing?.agentCommissionPercent)) &&
        Number(booking.pricing.agentCommissionPercent) > 0
          ? Number(booking.pricing.agentCommissionPercent)
          : cfgAgentComm;
      const commission =
        booking.pricing?.agentCommissionAmount !== undefined && booking.pricing?.agentCommissionAmount !== null
          ? booking.pricing.agentCommissionAmount
          : Math.round((booking.pricing?.totalAmount || 0) * (effectiveAgentCommPct / 100));
      const vestDate = new Date();
      vestDate.setDate(vestDate.getDate() + 7);

      await CommissionRecord.create({
        agentId: booking.agentId,
        farmerId: booking.farmerId,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        totalBookingAmount: booking.pricing.totalAmount,
        commissionPercent: effectiveAgentCommPct,
        commissionAmount: commission,
        status: 'pending',
        vestDate,
      });

      let agentWallet = await Wallet.findOne({ userId: booking.agentId });
      if (!agentWallet) {
        agentWallet = await Wallet.create({
          userId: booking.agentId,
          userRole: 'agent',
          balance: 0,
          pendingBalance: 0,
          vestedBalance: 0,
          totalEarned: 0,
        });
      }
      agentWallet.pendingBalance += commission;
      await agentWallet.save();
        await Transaction.create({
          walletId: agentWallet._id,
          userId: booking.agentId,
          userRole: 'agent',
          type: 'commission_earned',
          amount: commission,
          balanceAfter: agentWallet.balance,
          status: 'pending',
          referenceType: 'booking',
          referenceId: booking._id,
          description: `Referral commission pending vesting for booking #${booking.bookingNumber}`,
        });
      emitToUser(booking.agentId, 'commission_update', {
        amount: commission,
        bookingNumber: booking.bookingNumber,
        vestDate,
      });
    }

    return { settled: true, providerPayout };
  } catch (err) {
    // Release the claim so settlement can be retried rather than silently losing the payout.
    await Booking.updateOne({ _id: bookingId }, { $set: { 'payment.status': 'escrow_locked' } });
    console.error(`[Settlement] Failed for booking ${bookingId}:`, err.message);
    throw err;
  }
};

/**
 * Returns the farmer's escrow-locked money after a cancellation.
 * Atomically claims `escrow_locked` -> `refund_pending` first to prevent double refunds.
 */
const refundBooking = async (bookingOrId) => {
  const targetId = bookingOrId?._id || bookingOrId;
  if (!targetId) return { status: 'unknown' };

  const booking = await Booking.findOneAndUpdate(
    { _id: targetId, 'payment.status': 'escrow_locked' },
    { $set: { 'payment.status': 'refund_pending' } },
    { new: true }
  );

  if (!booking) {
    const existing = await Booking.findById(targetId).select('payment.status');
    return { status: existing?.payment?.status || 'unknown' };
  }

  const refundAmount = Number(booking.pricing?.totalAmount || 0);

  const creditFarmerWalletRefund = async (desc) => {
    let wallet = await Wallet.findOne({ userId: booking.farmerId });
    if (!wallet) {
      wallet = await Wallet.create({ userId: booking.farmerId, userRole: 'farmer', balance: 0 });
    }
    wallet.balance = Number(wallet.balance || 0) + refundAmount;
    await wallet.save();

    await Transaction.create({
      walletId: wallet._id,
      userId: booking.farmerId,
      userRole: 'farmer',
      type: 'credit',
      amount: refundAmount,
      balanceAfter: wallet.balance,
      description: desc,
      referenceType: 'refund',
      referenceId: booking._id,
      status: 'completed',
    });

    booking.payment.status = 'refunded';
    await booking.save();
    return { status: 'refunded', refundedVia: 'wallet' };
  };

  if (booking.payment.method === 'wallet') {
    return creditFarmerWalletRefund(
      `Admin Escrow refund to Farmer Wallet for cancelled booking #${booking.bookingNumber}`
    );
  }

  const paymentId = booking.payment.transactionId;
  const isRealGatewayPaymentId =
    paymentId && paymentId.startsWith('pay_') && !/^pay_\d{10,}$/.test(paymentId);

  if (isRealGatewayPaymentId) {
    try {
      await initiateRefund({
        paymentId,
        amount: refundAmount,
        notes: { bookingNumber: booking.bookingNumber },
      });

      let wallet = await Wallet.findOne({ userId: booking.farmerId });
      if (!wallet) {
        wallet = await Wallet.create({ userId: booking.farmerId, userRole: 'farmer', balance: 0 });
      }
      await Transaction.create({
        walletId: wallet._id,
        userId: booking.farmerId,
        userRole: 'farmer',
        type: 'credit',
        amount: refundAmount,
        balanceAfter: wallet.balance,
        description: `Admin Escrow Razorpay refund (${paymentId}) for cancelled booking #${booking.bookingNumber}`,
        referenceType: 'refund',
        referenceId: booking._id,
        status: 'completed',
      });

      booking.payment.status = 'refunded';
      await booking.save();
      return { status: 'refunded', refundedVia: 'razorpay' };
    } catch (err) {
      console.warn(
        `[Refund] Gateway refund unavailable for ${booking.bookingNumber} (${err.message}), crediting Farmer Wallet instead.`
      );
    }
  }

  return creditFarmerWalletRefund(
    `Admin Escrow refund credited to Farmer Wallet for cancelled booking #${booking.bookingNumber}`
  );
};

module.exports = { settleBooking, refundBooking };

