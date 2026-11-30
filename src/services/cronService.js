const cron = require('node-cron');
const Booking = require('../models/Booking');
const CommissionRecord = require('../models/CommissionRecord');
const Wallet = require('../models/Wallet');
const Transaction = require('../models/Transaction');
const Notification = require('../models/Notification');
const { emitToUser, emitToBooking, emitToRole } = require('../socket/socketHandler');
const { EVENTS, notifyUser } = require('./notificationService');
const { getBookingScheduledStart, isTrackingWindowOpen } = require('../utils/trackingWindow');

/**
 * Scan for matured pending commissions and vest them into Agent withdrawable wallets.
 */
const vestPendingCommissions = async () => {
  const now = new Date();
  console.log(`[CronService] [${now.toISOString()}] Running commission vesting scan...`);

  try {
    const pendingCommissions = await CommissionRecord.find({
      status: 'pending',
      vestDate: { $lte: now },
    });

    if (pendingCommissions.length === 0) {
      console.log('[CronService] No commissions due for vesting at this time.');
      return { success: true, count: 0, totalAmount: 0 };
    }

    let totalVestedAmount = 0;
    const processedIds = [];

    for (const record of pendingCommissions) {
      record.status = 'vested';
      record.vestedAt = now;
      await record.save();

      // Find or create agent wallet
      let wallet = await Wallet.findOne({ userId: record.agentId });
      if (!wallet) {
        wallet = await Wallet.create({
          userId: record.agentId,
          userRole: 'agent',
          balance: 0,
          pendingBalance: 0,
          vestedBalance: 0,
          totalEarned: 0,
          totalWithdrawn: 0,
        });
      }

      const amount = record.commissionAmount;
      wallet.pendingBalance = Math.max(0, wallet.pendingBalance - amount);
      wallet.balance += amount;
      wallet.vestedBalance += amount;
      await wallet.save();

      // Create Ledger Transaction
      await Transaction.create({
        walletId: wallet._id,
        userId: record.agentId,
        userRole: 'agent',
        type: 'commission_vested',
        amount,
        balanceAfter: wallet.balance,
        status: 'completed',
        referenceType: 'booking',
        referenceId: record.bookingId,
        description: `Commission vested for Booking #${record.bookingNumber} (${record.commissionPercent}%)`,
        metadata: {
          commissionRecordId: record._id,
          bookingNumber: record.bookingNumber,
        },
      });

      // Send In-App Notification
      await Notification.create({
        userId: record.agentId,
        userRole: 'agent',
        title: 'Commission Vested & Withdrawable! 💰',
        body: `₹${amount.toLocaleString('en-IN')} commission for Booking #${record.bookingNumber} is now vested in your wallet and available for immediate bank transfer.`,
        type: 'commission_vested',
        referenceId: record._id,
        referenceModel: 'CommissionRecord',
      });

      // Real-time Push via Socket
      try {
        emitToUser(record.agentId.toString(), 'wallet_updated', {
          balance: wallet.balance,
          vestedAmount: amount,
          bookingNumber: record.bookingNumber,
        });
      } catch (err) {
        // Socket emit failure shouldn't fail cron
      }

      totalVestedAmount += amount;
      processedIds.push(record._id);
    }

    console.log(`[CronService] Successfully vested ${processedIds.length} commissions totalling ₹${totalVestedAmount}`);
    return {
      success: true,
      count: processedIds.length,
      totalAmount: totalVestedAmount,
      commissionIds: processedIds,
    };
  } catch (error) {
    console.error('[CronService] Error vesting commissions:', error);
    throw error;
  }
};

/**
 * Scan assigned bookings entering the 1-hour pre-start GPS tracking window.
 */
const notifyUpcomingTrackingWindows = async () => {
  const now = new Date();
  const candidates = await Booking.find({
    status: 'assigned',
    preStartTrackingNotified: { $ne: true },
  }).select('_id bookingNumber farmerId providerId scheduledDate timeSlot status preStartTrackingNotified');

  let activatedCount = 0;
  for (const booking of candidates) {
    if (!isTrackingWindowOpen(booking, now)) continue;

    booking.preStartTrackingNotified = true;
    await booking.save();
    activatedCount++;

    const scheduledStartAt = getBookingScheduledStart(booking);
    const payload = {
      bookingId: String(booking._id),
      bookingNumber: booking.bookingNumber,
      scheduledStartAt,
      trackingWindowOpen: true,
    };

    try {
      emitToBooking(String(booking._id), 'tracking_window_opened', payload);
      if (booking.providerId) emitToUser(String(booking.providerId), 'tracking_window_opened', payload);
      if (booking.farmerId) emitToUser(String(booking.farmerId), 'tracking_window_opened', payload);
      emitToRole('admin', 'tracking_window_opened', payload);
    } catch (_) {}

    if (booking.providerId) {
      await notifyUser({
        userId: booking.providerId,
        bookingId: booking._id,
        eventType: EVENTS.TRACKING_WINDOW_OPENED,
        title: `📍 Live GPS Active (#${booking.bookingNumber})`,
        message: 'Your scheduled job starts within 1 hour — live GPS sharing with the farmer is now active.',
        data: { bookingId: String(booking._id), action: 'start_gps_tracking' },
        dedupeSuffix: 'provider',
      });
    }

    if (booking.farmerId) {
      await notifyUser({
        userId: booking.farmerId,
        bookingId: booking._id,
        eventType: EVENTS.TRACKING_WINDOW_OPENED,
        title: `🚜 Operator Live Tracking Active (#${booking.bookingNumber})`,
        message: 'Your service starts within 1 hour. You can now track your operator live on the map.',
        data: { bookingId: String(booking._id), action: 'open_live_tracking' },
        dedupeSuffix: 'farmer',
      });
    }
  }

  return { success: true, activatedCount };
};

/**
 * Initialize Background Automated Cron Jobs
 */
const initCronJobs = () => {
  // Run daily at midnight (00:00:00)
  cron.schedule('0 0 * * *', async () => {
    try {
      await vestPendingCommissions();
    } catch (err) {
      console.error('[CronService] Scheduled midnight job encountered an error:', err.message);
    }
  });

  // Check every 1 minute for bookings entering the 1-hour pre-start GPS tracking window
  cron.schedule('* * * * *', async () => {
    try {
      await notifyUpcomingTrackingWindows();
    } catch (err) {
      console.error('[CronService] 1-hour pre-start tracking scan failed:', err.message);
    }
  });

  console.log('[CronService] Automated commission vesting & 1-hr GPS tracking cron schedulers initialized.');
};

module.exports = {
  initCronJobs,
  vestPendingCommissions,
  notifyUpcomingTrackingWindows,
};
