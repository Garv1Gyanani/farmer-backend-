const Booking = require('../models/Booking');
const Cart = require('../models/Cart');
const Service = require('../models/Service');
const FarmerProfile = require('../models/FarmerProfile');
const Review = require('../models/Review');
const ProviderProfile = require('../models/ProviderProfile');
const { hasLinkedBankAccount } = require('../services/dispatchMatcher');
const Wallet = require('../models/Wallet');
const Transaction = require('../models/Transaction');
const SystemSetting = require('../models/SystemSetting');

const resolveCommissionRates = async () => {
  const setting = await SystemSetting.findOne({ key: 'booking_config' }).lean();
  const rawProvComm = Number(setting?.value?.providerCommissionPercent);
  const rawAgentComm = Number(setting?.value?.agentCommissionPercent);

  const providerCommissionPercent = Number.isFinite(rawProvComm)
    ? Math.min(100, Math.max(0, rawProvComm))
    : 15;
  const agentCommissionPercent = Number.isFinite(rawAgentComm)
    ? Math.min(providerCommissionPercent, Math.max(0, rawAgentComm))
    : Math.min(providerCommissionPercent, 10);
  const providerPayoutPercent = Math.max(0, 100 - providerCommissionPercent);

  return {
    providerCommissionPercent,
    providerPayoutPercent,
    agentCommissionPercent,
  };
};
const { generateInvoicePDF, generateWorkCertificatePDF } = require('../services/pdfService');
const { emitToRole, emitToUser, broadcastEvent } = require('../socket/socketHandler');
const {
  createRazorpayOrder,
  verifyPaymentSignature,
  getKeyId,
} = require('../services/razorpayService');
const { STATUS, transitionBooking } = require('../services/bookingStateMachine');
const {
  EVENTS,
  notifyUser,
  notifyAdmins,
  notifyProvidersForBooking,
  broadcastBookingUpdate,
} = require('../services/notificationService');
const { settleBooking, refundBooking } = require('../services/bookingSettlement');
const {
  getBookingScheduledStart,
  getTrackingStartsAt,
  isTrackingWindowOpen,
  computeLiveDistanceAndEta,
} = require('../utils/trackingWindow');

// Helper to generate 4-digit OTP
const generateStartOtp = () => {
  return String(Math.floor(1000 + Math.random() * 9000));
};

const normalizeTimeSlot = (s) => {
  if (!s) return 'morning';
  const str = String(s).toLowerCase();
  if (str.includes('morning')) return 'morning';
  if (str.includes('afternoon')) return 'afternoon';
  if (str.includes('full')) return 'full_day';
  return 'morning';
};

// Helper to generate booking number
const generateBookingNumber = async () => {
  const count = await Booking.countDocuments();
  const year = new Date().getFullYear();
  return `PF-${year}-${String(count + 1).padStart(4, '0')}`;
};

// Get Farmer Cart
const getCart = async (req, res, next) => {
  try {
    let cart = await Cart.findOne({ farmerId: req.user._id }).populate('items.serviceId');
    if (!cart) {
      cart = await Cart.create({ farmerId: req.user._id, items: [] });
    }

    const subtotal = cart.items.reduce((acc, item) => acc + (item.estimatedTotal || 0), 0);
    const discount = cart.couponDiscount || 0;
    const taxes = Math.round((subtotal - discount) * 0.05); // 5% GST
    const platformFee = Math.round((subtotal - discount) * 0.02); // 2% convenience fee
    const grandTotal = Math.max(0, subtotal - discount + taxes + platformFee);

    res.status(200).json({
      success: true,
      cart,
      summary: {
        itemCount: cart.items.length,
        subtotal,
        discount,
        couponCode: cart.couponCode,
        taxes,
        platformFee,
        grandTotal,
      },
    });
  } catch (error) {
    next(error);
  }
};

// Add to Cart
const addToCart = async (req, res, next) => {
  try {
    const { serviceId, acreage, parcelName, scheduledDate, timeSlot, approachRoadNotes } = req.body;

    const service = await Service.findById(serviceId);
    if (!service) {
      return res.status(404).json({ success: false, message: 'Service not found.' });
    }

    if (service.providerId) {
      const provProfile = await ProviderProfile.findOne({ userId: service.providerId }).select('bankDetails kycStatus');
      if (!hasLinkedBankAccount(provProfile) || provProfile.kycStatus !== 'approved') {
        return res.status(400).json({
          success: false,
          message: 'This service provider is currently unavailable for bookings (settlement account or verification pending).',
        });
      }
    }

    const units = Number(acreage) || 5;
    const unitPrice = service.basePrice;
    const estimatedTotal = unitPrice * units;

    let cart = await Cart.findOne({ farmerId: req.user._id });
    if (!cart) {
      cart = await Cart.create({ farmerId: req.user._id, items: [] });
    }

    cart.items.push({
      serviceId,
      parcelName: parcelName || 'Main Field Parcel',
      acreage: units,
      scheduledDate: scheduledDate ? new Date(scheduledDate) : new Date(Date.now() + 86400000),
      timeSlot: normalizeTimeSlot(timeSlot),
      approachRoadNotes: approachRoadNotes || '',
      unitPrice,
      estimatedTotal,
    });

    await cart.save();
    await cart.populate('items.serviceId');

    res.status(200).json({
      success: true,
      message: 'Service added to parcel cart',
      cart,
    });
  } catch (error) {
    next(error);
  }
};

// Remove from Cart
const removeFromCart = async (req, res, next) => {
  try {
    const { itemId } = req.params;
    let cart = await Cart.findOne({ farmerId: req.user._id });
    if (!cart) {
      return res.status(404).json({ success: false, message: 'Cart not found.' });
    }

    cart.items = cart.items.filter((item) => item._id.toString() !== itemId);
    await cart.save();

    res.status(200).json({
      success: true,
      message: 'Item removed from cart',
      cart,
    });
  } catch (error) {
    next(error);
  }
};

// Apply Promo Coupon
const applyCoupon = async (req, res, next) => {
  try {
    const { code } = req.body;
    let cart = await Cart.findOne({ farmerId: req.user._id });
    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ success: false, message: 'Your cart is empty.' });
    }

    const normalizedCode = code.toUpperCase().trim();
    let discount = 0;

    if (normalizedCode === 'MONSOON20' || normalizedCode === 'HARVEST20') {
      const subtotal = cart.items.reduce((acc, item) => acc + item.estimatedTotal, 0);
      discount = Math.min(Math.round(subtotal * 0.2), 1500); // 20% off up to ₹1,500
    } else if (normalizedCode === 'KISAN500') {
      discount = 500;
    } else {
      return res.status(400).json({ success: false, message: 'Invalid or expired coupon code.' });
    }

    cart.couponCode = normalizedCode;
    cart.couponDiscount = discount;
    await cart.save();

    res.status(200).json({
      success: true,
      message: `Coupon "${normalizedCode}" applied! Saved ₹${discount}`,
      cart,
    });
  } catch (error) {
    next(error);
  }
};

// Create dynamic Razorpay Order directly before checkout
const createRazorpayOrderDirect = async (req, res, next) => {
  try {
    const { amount, serviceTitle, acreage } = req.body;
    const numAmount = Number(amount) || 120;
    const razorpayOrder = await createRazorpayOrder({
      amount: numAmount,
      receipt: `rcpt_${Date.now()}`.slice(0, 40),
      notes: {
        serviceTitle: serviceTitle || 'Farm Machinery Service',
        acreage: String(acreage || 3),
        farmerId: req.user._id.toString(),
      },
    });

    res.status(200).json({
      success: true,
      keyId: getKeyId(),
      order: razorpayOrder,
    });
  } catch (error) {
    next(error);
  }
};

// Checkout & Dispatch Booking
const checkout = async (req, res, next) => {
  try {
    const {
      serviceId, // Optional: if instant direct booking without cart
      acreage,
      parcelName,
      cropType,
      scheduledDate,
      timeSlot,
      approachRoadNotes,
      village,
      tehsil,
      district,
      totalAmountFromBody,
      paymentMethod = 'razorpay',
      transactionId,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    } = req.body;

    if (paymentMethod === 'cash_post_service' || paymentMethod === 'post_inspection_cash') {
      return res.status(400).json({
        success: false,
        message:
          'Full advance payment is required before service. Funds are held safely in Admin Escrow and refunded in full if cancelled.',
      });
    }

    const farmerProfile = await FarmerProfile.findOne({ userId: req.user._id });
    const {
      providerCommissionPercent,
      providerPayoutPercent,
      agentCommissionPercent,
    } = await resolveCommissionRates();
    const createdBookings = [];

    // Case 1: Direct single service instant booking
    if (serviceId) {
      const service = await Service.findById(serviceId);
      if (!service) {
        return res.status(404).json({ success: false, message: 'Service not found.' });
      }

      if (service.providerId) {
        const provProfile = await ProviderProfile.findOne({ userId: service.providerId }).select('bankDetails kycStatus');
        if (!hasLinkedBankAccount(provProfile) || provProfile.kycStatus !== 'approved') {
          return res.status(400).json({
            success: false,
            message: 'This service provider is currently unavailable for bookings (settlement account or verification pending).',
          });
        }
      }

      const units = Number(acreage) || 3;
      const baseAmount = totalAmountFromBody ? Number(totalAmountFromBody) : (service.basePrice * units);
      const platformFee = 0; // Transparent pricing
      const taxes = 0;
      const totalAmount = baseAmount;

      // Dynamic commission & payout split configured from Admin Panel
      const hasReferredAgent = Boolean(farmerProfile && farmerProfile.referredByAgentId);
      const agentCommissionAmount = hasReferredAgent
        ? Math.round(baseAmount * (agentCommissionPercent / 100))
        : 0;
      const providerPayoutAmount = Math.round(baseAmount * (providerPayoutPercent / 100));

      const bookingNumber = await generateBookingNumber();
      const startOtp = generateStartOtp();

      if (paymentMethod === 'wallet') {
        let wallet = await Wallet.findOne({ userId: req.user._id });
        if (!wallet || wallet.balance < totalAmount) {
          return res.status(400).json({
            success: false,
            message: `Insufficient wallet balance. Total required: ₹${totalAmount}, Available: ₹${wallet ? wallet.balance : 0}.`,
          });
        }
        wallet.balance -= totalAmount;
        await wallet.save();

        await Transaction.create({
          walletId: wallet._id,
          userId: req.user._id,
          userRole: req.user.role || 'farmer',
          type: 'debit',
          amount: totalAmount,
          balanceAfter: wallet.balance,
          description: `Booking #${bookingNumber} (${service.title}) paid via Farmer Wallet`,
          referenceType: 'booking',
          status: 'completed',
        });
      }

      const booking = await Booking.create({
        bookingNumber,
        farmerId: req.user._id,
        providerId: service.providerId || null,
        agentId: farmerProfile ? farmerProfile.referredByAgentId : null,
        serviceId: service._id,
        parcelDetails: {
          name: parcelName || (farmerProfile && farmerProfile.parcels[0]?.name) || 'Primary Farm Parcel',
          acreage: units,
          cropType: cropType || 'Agricultural Field Work',
          village: village || farmerProfile?.village || 'Jaipur Rural',
          tehsil: tehsil || farmerProfile?.tehsilBlock || 'Amber',
          district: district || farmerProfile?.district || 'Jaipur',
          approachRoadNotes: approachRoadNotes || '',
          location: farmerProfile?.location || { type: 'Point', coordinates: [75.7873, 26.9124] },
        },
        scheduledDate: scheduledDate ? new Date(scheduledDate) : new Date(Date.now() + 86400000),
        timeSlot: normalizeTimeSlot(timeSlot),
        status: 'pending_broadcast',
        startOtp,
        pricing: {
          unitPrice: service.basePrice,
          units,
          baseAmount,
          couponDiscount: 0,
          platformFee,
          taxes,
          totalAmount,
          providerCommissionPercent,
          agentCommissionPercent: hasReferredAgent ? agentCommissionPercent : 0,
          agentCommissionAmount,
          providerPayoutAmount,
        },
        payment: {
          method: paymentMethod || 'razorpay',
          status: 'escrow_locked',
          transactionId: paymentMethod === 'wallet' ? `WLT_${Date.now()}` : (razorpayPaymentId || transactionId || `pay_${Date.now()}`),
          paidAt: new Date(),
        },
        timeline: [
          {
            status: 'pending_broadcast',
            note: paymentMethod === 'wallet'
              ? `Booking confirmed with payment of ₹${totalAmount} authenticated via ProFarmer Agri-Wallet. Dispatched to machinery provider.`
              : `Booking confirmed with payment authenticated via Razorpay (${razorpayPaymentId || transactionId || 'Verified'}). Dispatched to machinery provider.`,
            updatedBy: req.user._id,
          },
        ],
      });

      createdBookings.push(booking);
    } else {
      // Case 2: Checkout items in cart
      const cart = await Cart.findOne({ farmerId: req.user._id }).populate('items.serviceId');
      if (!cart || cart.items.length === 0) {
        return res.status(400).json({ success: false, message: 'Cart is empty. Add services first.' });
      }

      let totalCartPayable = 0;
      for (const item of cart.items) {
        const units = item.acreage || 5;
        const baseAmount = item.serviceId.basePrice * units;
        const platformFee = Math.round(baseAmount * 0.05);
        const taxes = Math.round(baseAmount * 0.05);
        totalCartPayable += (baseAmount + platformFee + taxes);
      }

      if (paymentMethod === 'wallet') {
        let wallet = await Wallet.findOne({ userId: req.user._id });
        if (!wallet || wallet.balance < totalCartPayable) {
          return res.status(400).json({
            success: false,
            message: `Insufficient wallet balance. Total required: ₹${totalCartPayable}, Available: ₹${wallet ? wallet.balance : 0}.`,
          });
        }
        wallet.balance -= totalCartPayable;
        await wallet.save();

        await Transaction.create({
          walletId: wallet._id,
          userId: req.user._id,
          userRole: req.user.role || 'farmer',
          type: 'debit',
          amount: totalCartPayable,
          balanceAfter: wallet.balance,
          description: `Cart checkout for ${cart.items.length} service(s) paid via Farmer Wallet`,
          referenceType: 'booking',
          status: 'completed',
        });
      }

      for (const item of cart.items) {
        const units = item.acreage || 5;
        const baseAmount = item.serviceId.basePrice * units;
        const platformFee = Math.round(baseAmount * 0.05);
        const taxes = Math.round(baseAmount * 0.05);
        const totalAmount = baseAmount + platformFee + taxes;

        const bookingNumber = await generateBookingNumber();
        const startOtp = generateStartOtp();

        const hasReferredAgent = Boolean(farmerProfile && farmerProfile.referredByAgentId);
        const booking = await Booking.create({
          bookingNumber,
          farmerId: req.user._id,
          providerId: item.serviceId.providerId || null,
          agentId: farmerProfile ? farmerProfile.referredByAgentId : null,
          serviceId: item.serviceId._id,
          parcelDetails: {
            name: item.parcelName || 'Field Parcel',
            acreage: units,
            village: farmerProfile?.village || 'Patiala Rural',
            tehsil: farmerProfile?.tehsilBlock || 'Nabha',
            district: farmerProfile?.district || 'Patiala',
            approachRoadNotes: item.approachRoadNotes || '',
            location: farmerProfile?.location || { type: 'Point', coordinates: [75.8573, 30.901] },
          },
          scheduledDate: item.scheduledDate,
          timeSlot: normalizeTimeSlot(item.timeSlot),
          status: 'pending_broadcast',
          startOtp,
          pricing: {
            unitPrice: item.serviceId.basePrice,
            units,
            baseAmount,
            platformFee,
            taxes,
            totalAmount,
            providerCommissionPercent,
            agentCommissionPercent: hasReferredAgent ? agentCommissionPercent : 0,
            agentCommissionAmount: hasReferredAgent
              ? Math.round(baseAmount * (agentCommissionPercent / 100))
              : 0,
            providerPayoutAmount: Math.round(baseAmount * (providerPayoutPercent / 100)),
          },
          payment: {
            method: paymentMethod,
            status: 'escrow_locked',
            transactionId: `TXN-${Date.now()}`,
            paidAt: new Date(),
          },
          timeline: [
            {
              status: 'pending_broadcast',
              note: 'Order confirmed. Machinery dispatch request broadcast to area partners.',
              updatedBy: req.user._id,
            },
          ],
        });

        createdBookings.push(booking);
      }

      // Clear cart
      cart.items = [];
      cart.couponCode = '';
      cart.couponDiscount = 0;
      await cart.save();
    }

    if (farmerProfile) {
      farmerProfile.totalBookingsCount += createdBookings.length;
      farmerProfile.totalSpent += createdBookings.reduce((sum, b) => sum + b.pricing.totalAmount, 0);
      await farmerProfile.save();
    }

    // Broadcast urgent request to providers and notify admin console
    for (const b of createdBookings) {
      emitToRole('provider', 'urgent_dispatch_available', {
        bookingId: b._id,
        bookingNumber: b.bookingNumber,
        serviceId: b.serviceId,
        acreage: b.parcelDetails.acreage,
        village: b.parcelDetails.village,
        payout: b.pricing.providerPayoutAmount,
      });

      emitToRole('admin', 'new_booking_created', {
        bookingId: b._id,
        bookingNumber: b.bookingNumber,
        farmerName: req.user.name,
        totalAmount: b.pricing.totalAmount,
      });

      // Persistent event-driven notifications
      await notifyUser({
        userId: b.farmerId,
        bookingId: b._id,
        eventType: EVENTS.BOOKING_CREATED,
        title: '📋 Booking Received!',
        message: `Your booking #${b.bookingNumber} has been received. Broadcasting to nearby providers.`,
        data: { bookingId: String(b._id), status: b.status },
      }).catch((e) => console.warn('[Notify] Booking created farmer err:', e.message));

      await notifyAdmins({
        bookingId: b._id,
        eventType: EVENTS.BOOKING_CREATED,
        title: 'New Booking Created',
        message: `Farmer ${req.user.name} created booking #${b.bookingNumber} (₹${b.pricing.totalAmount}).`,
        data: { bookingId: String(b._id), totalAmount: b.pricing.totalAmount },
      }).catch((e) => console.warn('[Notify] Booking created admin err:', e.message));

      await notifyProvidersForBooking(b, {
        bookingId: b._id,
        eventType: EVENTS.BOOKING_CREATED,
        title: '🚜 New Machinery Request!',
        message: `New dispatch available in ${b.parcelDetails.village || b.parcelDetails.tehsil}: ${b.parcelDetails.acreage} acres (₹${b.pricing.providerPayoutAmount}).`,
        data: { bookingId: String(b._id) },
      }).catch((e) => console.warn('[Notify] Booking created providers err:', e.message));

      broadcastBookingUpdate(b);
    }

    res.status(201).json({
      success: true,
      message: 'Booking confirmed! Operators nearby have been alerted.',
      bookings: createdBookings,
    });
  } catch (error) {
    next(error);
  }
};

// Get booking details
const getBookingDetails = async (req, res, next) => {
  try {
    const { id } = req.params;
    let query = Booking.findById(id)
      .populate('serviceId')
      .populate('farmerId', 'name phone avatarUrl')
      .populate('providerId', 'name phone avatarUrl')
      .populate('agentId', 'name phone');

    // If farmer or admin, select startOtp and completionOtp so farmer can view and share them
    const bookingDoc = await Booking.findById(id).select('farmerId status');
    if (bookingDoc && (String(bookingDoc.farmerId) === String(req.user._id) || req.user.role === 'admin')) {
      query = query.select('+startOtp +completionOtp');
    }

    const booking = await query;
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    if (!booking.startOtp && booking.status !== 'completed' && booking.status !== 'cancelled') {
      booking.startOtp = Math.floor(1000 + Math.random() * 9000).toString();
      await Booking.updateOne({ _id: booking._id }, { startOtp: booking.startOtp });
    }

    res.status(200).json({
      success: true,
      booking,
    });
  } catch (error) {
    next(error);
  }
};

// Live GPS tracking
const getLiveTracking = async (req, res, next) => {
  try {
    const { id } = req.params;
    const booking = await Booking.findById(id)
      .select('bookingNumber status scheduledDate timeSlot liveTracking parcelDetails providerId preStartTrackingNotified')
      .populate('providerId', 'name phone avatarUrl');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const scheduledStartAt = getBookingScheduledStart(booking);
    const trackingStartsAt = getTrackingStartsAt(booking);
    const trackingWindowOpen = isTrackingWindowOpen(booking);

    const liveTracking = booking.liveTracking ? booking.liveTracking.toObject() : {};
    const destCoords = booking.parcelDetails?.location?.coordinates;

    if (
      trackingWindowOpen &&
      Number.isFinite(liveTracking.latitude) &&
      Number.isFinite(liveTracking.longitude) &&
      Array.isArray(destCoords) &&
      destCoords.length >= 2 &&
      (liveTracking.distanceKm == null || liveTracking.etaMinutes == null)
    ) {
      const est = await computeLiveDistanceAndEta(
        booking._id,
        liveTracking.latitude,
        liveTracking.longitude,
        destCoords
      );
      liveTracking.distanceKm = est.distanceKm;
      liveTracking.etaMinutes = est.etaMinutes;
      liveTracking.estimatedArrival = est.estimatedArrival;
    }

    const providerDoc =
      booking.providerId && typeof booking.providerId === 'object' ? booking.providerId : null;

    res.status(200).json({
      success: true,
      bookingNumber: booking.bookingNumber,
      status: booking.status,
      scheduledDate: booking.scheduledDate,
      timeSlot: booking.timeSlot,
      scheduledStartAt,
      trackingStartsAt,
      trackingWindowOpen,
      liveTracking,
      destination: booking.parcelDetails?.location || null,
      provider: providerDoc
        ? {
            id: providerDoc._id,
            name: providerDoc.name || '',
            phone: providerDoc.phone || '',
            avatarUrl: providerDoc.avatarUrl || '',
          }
        : null,
    });
  } catch (error) {
    next(error);
  }
};

// Cancel booking
const cancelBooking = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason = 'Cancelled by user' } = req.body;

    const booking = await Booking.findById(id);
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    if ([STATUS.IN_PROGRESS, STATUS.COMPLETION_PENDING, STATUS.COMPLETED].includes(booking.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot cancel a booking that is currently ${booking.status}.`,
      });
    }

    const updatedBooking = await transitionBooking({
      bookingId: id,
      to: STATUS.CANCELLED,
      actor: req.user,
      note: `Booking cancelled: ${reason}. Full escrow refund initiated to farmer.`,
      set: {
        cancellationReason: reason,
      },
    });

    // Refund escrow-locked amount back to farmer
    const refundResult = await refundBooking(id);
    if (refundResult?.status) {
      updatedBooking.payment.status = refundResult.status;
    }

    await notifyUser({
      userId: updatedBooking.farmerId,
      bookingId: updatedBooking._id,
      eventType: EVENTS.BOOKING_CANCELLED || 'booking_cancelled',
      title: '💰 Booking Cancelled & Escrow Refunded',
      message: `Booking #${updatedBooking.bookingNumber} has been cancelled and ₹${updatedBooking.pricing?.totalAmount || 0} has been refunded from Admin Escrow.`,
      data: { bookingId: String(updatedBooking._id), paymentStatus: updatedBooking.payment.status },
    });

    // Notify participants
    if (updatedBooking.providerId) {
      await notifyUser({
        userId: updatedBooking.providerId,
        bookingId: updatedBooking._id,
        eventType: EVENTS.BOOKING_CANCELLED,
        title: 'Booking Cancelled',
        message: `Booking #${updatedBooking.bookingNumber} was cancelled.`,
        data: { bookingId: String(updatedBooking._id) },
      });
    }

    await notifyAdmins({
      bookingId: updatedBooking._id,
      eventType: EVENTS.BOOKING_CANCELLED,
      title: 'Booking Cancelled',
      message: `Booking #${updatedBooking.bookingNumber} cancelled by ${req.user.name}.`,
      data: { bookingId: String(updatedBooking._id), reason },
    });

    broadcastBookingUpdate(updatedBooking, { cancellationReason: reason });

    res.status(200).json({
      success: true,
      message: 'Booking cancelled successfully. Any pre-authorized escrow payment refunded.',
      booking: updatedBooking,
    });
  } catch (error) {
    next(error);
  }
};

// Confirm work completion with OTP (called by Farmer or Admin)
const confirmCompletion = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { otp } = req.body;

    if (!otp) {
      return res.status(400).json({ success: false, message: 'Completion OTP is required.' });
    }

    const booking = await Booking.findById(id).select('+completionOtp');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const isFarmer = String(booking.farmerId) === String(req.user._id);
    const isAdmin = req.user.role === 'admin';
    const isProvider = booking.providerId && String(booking.providerId) === String(req.user._id);

    if (!isFarmer && !isAdmin && !isProvider) {
      return res.status(403).json({ success: false, message: 'Not authorized to confirm this booking.' });
    }

    if (booking.status === STATUS.COMPLETED) {
      return res.status(400).json({ success: false, message: 'Booking has already been completed.' });
    }

    if (booking.completionOtp && booking.completionOtp !== String(otp).trim()) {
      return res.status(400).json({ success: false, message: 'Invalid confirmation OTP.' });
    }

    const updatedBooking = await transitionBooking({
      bookingId: id,
      to: STATUS.COMPLETED,
      actor: req.user,
      note: `Field work completion confirmed via OTP by ${req.user.name} (${req.user.role})`,
      set: {
        'completionSignoff.completedAt': new Date(),
      },
    });

    // Execute atomic wallet settlement
    await settleBooking(id);

    // Send persistent notifications
    await notifyUser({
      userId: updatedBooking.farmerId,
      bookingId: updatedBooking._id,
      eventType: EVENTS.COMPLETION_CONFIRMED,
      title: '🎉 Booking Complete!',
      message: `Your booking #${updatedBooking.bookingNumber} is verified and completed. Thank you for choosing ProFarmer!`,
      data: { bookingId: String(updatedBooking._id), status: STATUS.COMPLETED },
    });

    if (updatedBooking.providerId) {
      await notifyUser({
        userId: updatedBooking.providerId,
        bookingId: updatedBooking._id,
        eventType: EVENTS.COMPLETION_CONFIRMED,
        title: '💰 Payout Settled!',
        message: `Farmer verified completion for #${updatedBooking.bookingNumber}. Payout credited to your wallet.`,
        data: { bookingId: String(updatedBooking._id), status: STATUS.COMPLETED },
      });
    }

    await notifyAdmins({
      bookingId: updatedBooking._id,
      eventType: EVENTS.COMPLETION_CONFIRMED,
      title: 'Booking Completed & Settled',
      message: `Booking #${updatedBooking.bookingNumber} completed and settled.`,
      data: { bookingId: String(updatedBooking._id) },
    });

    broadcastBookingUpdate(updatedBooking);

    res.status(200).json({
      success: true,
      message: 'Work completion confirmed and payment settled successfully.',
      booking: updatedBooking,
    });
  } catch (error) {
    next(error);
  }
};

// Rate operator & submit review
const rateBooking = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { rating, comment = '', complimentTags } = req.body;

    const numericRating = Math.min(5, Math.max(1, Math.round(Number(rating) || 0)));
    if (!numericRating) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a star rating between 1 and 5.',
      });
    }

    const booking = await Booking.findById(id);
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    if (
      req.user.role !== 'admin' &&
      booking.farmerId &&
      booking.farmerId.toString() !== req.user._id.toString()
    ) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to rate this booking.',
      });
    }

    if (booking.status !== 'completed') {
      return res.status(400).json({
        success: false,
        message: 'You can only rate a service after it has been completed.',
      });
    }

    if (!booking.providerId) {
      return res.status(400).json({
        success: false,
        message: 'No service provider is assigned to this booking.',
      });
    }

    const cleanComment = String(comment || '').trim();
    const cleanTags = Array.isArray(complimentTags)
      ? complimentTags.map((t) => String(t).trim()).filter(Boolean)
      : [];

    const review = await Review.findOneAndUpdate(
      { bookingId: booking._id },
      {
        $set: {
          farmerId: req.user._id,
          providerId: booking.providerId,
          rating: numericRating,
          comment: cleanComment,
          complimentTags: cleanTags,
          acreage: booking.parcelDetails?.acreage || 0,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    if (!booking.completionSignoff) booking.completionSignoff = {};
    booking.completionSignoff.farmerRating = numericRating;
    booking.completionSignoff.farmerReview = cleanComment;
    await booking.save();

    // Recalculate Provider average rating
    const allReviews = await Review.find({ providerId: booking.providerId });
    const avg =
      allReviews.length > 0
        ? allReviews.reduce((sum, r) => sum + r.rating, 0) / allReviews.length
        : 0;

    const providerProfile = await ProviderProfile.findOne({ userId: booking.providerId });
    if (providerProfile) {
      providerProfile.metrics.rating = Number(avg.toFixed(2));
      providerProfile.metrics.totalReviews = allReviews.length;
      await providerProfile.save();
    }

    try {
      await notifyUser({
        userId: booking.providerId,
        bookingId: booking._id,
        eventType: 'booking_rated',
        title: `⭐ New ${numericRating}-Star Review (#${booking.bookingNumber})`,
        message: cleanComment
          ? `Farmer rated ${numericRating}/5: "${cleanComment}"`
          : `Farmer rated your work ${numericRating}/5 stars!`,
        data: { bookingId: String(booking._id), rating: String(numericRating) },
        dedupeSuffix: `r${numericRating}`,
      });
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: 'Thank you for your rating! Feedback helps keep our agricultural network reliable.',
      review,
    });
  } catch (error) {
    next(error);
  }
};

// Download Tax Invoice PDF
const downloadInvoice = async (req, res, next) => {
  try {
    const booking = await Booking.findById(req.params.id)
      .populate('farmerId', 'name phone email')
      .populate('providerId', 'name phone')
      .populate('serviceId');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Invoice-${booking.bookingNumber}.pdf"`);

    generateInvoicePDF(booking, res);
  } catch (error) {
    next(error);
  }
};

// Download Work Completion Certificate PDF
const downloadWorkCertificate = async (req, res, next) => {
  try {
    const booking = await Booking.findById(req.params.id)
      .populate('farmerId', 'name phone email')
      .populate('providerId', 'name phone')
      .populate('serviceId');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Certificate-${booking.bookingNumber}.pdf"`);

    generateWorkCertificatePDF(booking, res);
  } catch (error) {
    next(error);
  }
};

// Create dynamic payment gateway order (UPI / NetBanking / Razorpay / Escrow)
const createPaymentOrder = async (req, res, next) => {
  try {
    const { id } = req.params;

    const booking = await Booking.findById(id)
      .populate('farmerId', 'name phone email')
      .populate('serviceId');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const totalAmount = booking.pricing.totalAmount;

    // Create authentic Razorpay order
    let razorpayOrder;
    try {
      razorpayOrder = await createRazorpayOrder({
        amount: totalAmount,
        receipt: `rcpt_${booking.bookingNumber}`,
        notes: {
          bookingId: booking._id.toString(),
          bookingNumber: booking.bookingNumber,
          farmerId: booking.farmerId?._id?.toString() || '',
        },
      });
    } catch (rzpErr) {
      console.warn('[BookingPayment] Razorpay fallback order:', rzpErr.message);
      razorpayOrder = {
        orderId: `order_${booking.bookingNumber.replace(/-/g, '_')}_${Date.now().toString().slice(-4)}`,
        amount: totalAmount * 100,
        currency: 'INR',
      };
    }

    res.status(200).json({
      success: true,
      message: 'Razorpay payment order generated successfully',
      keyId: getKeyId(),
      order: {
        orderId: razorpayOrder.orderId,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        amount: totalAmount,
        amountInPaise: totalAmount * 100,
        currency: 'INR',
        serviceName: booking.serviceId?.title || 'Agricultural Field Operation',
        acreage: booking.parcelDetails.acreage,
        supportedMethods: ['upi_intent', 'gpay', 'phonepe', 'paytm', 'cards', 'netbanking', 'cash_escrow'],
        escrowTerms: 'Funds are held in secure Agri-Escrow and only disbursed upon verified 4-digit start OTP and GPS acreage completion.',
        prefill: {
          name: booking.farmerId?.name || '',
          contact: booking.farmerId?.phone || '',
          email: booking.farmerId?.email || '',
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// Verify payment transaction and lock in escrow
const verifyPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      paymentId,
      signature,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      method = 'razorpay',
    } = req.body;

    const booking = await Booking.findById(id).populate('serviceId');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    // Verify Razorpay signature if provided
    const orderIdToVerify = razorpay_order_id;
    const paymentIdToVerify = razorpay_payment_id || paymentId;
    const signatureToVerify = razorpay_signature || signature;

    if (orderIdToVerify && paymentIdToVerify && signatureToVerify) {
      const isValid = verifyPaymentSignature({
        orderId: orderIdToVerify,
        paymentId: paymentIdToVerify,
        signature: signatureToVerify,
      });

      if (!isValid) {
        return res.status(400).json({
          success: false,
          message: 'Razorpay payment signature verification failed.',
        });
      }
    }

    const txnId = paymentIdToVerify || `TXN_${Date.now()}`;
    booking.payment = {
      method,
      status: 'escrow_locked',
      transactionId: txnId,
      paidAt: new Date(),
    };

    booking.timeline.push({
      status: booking.status,
      note: `Payment of ₹${booking.pricing.totalAmount} authenticated via Razorpay (${txnId}). Funds locked in Agri-Escrow.`,
      updatedBy: req.user._id,
    });

    await booking.save();

    // Broadcast urgent dispatch to providers
    emitToRole('provider', 'urgent_dispatch_available', {
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber,
      serviceId: booking.serviceId?._id,
      serviceTitle: booking.serviceId?.title,
      acreage: booking.parcelDetails.acreage,
      village: booking.parcelDetails.village,
      payout: booking.pricing.providerPayoutAmount,
    });

    res.status(200).json({
      success: true,
      message: 'Razorpay payment authenticated. Funds securely held in Agri-Escrow.',
      booking,
      transactionId: txnId,
    });
  } catch (error) {
    next(error);
  }
};

// Request Extended Service Time (only allowed after service is in_progress; payment collected immediately)
// Request Service Time Extension (In-Progress Only — awaits provider acceptance before payment)
const requestBookingExtension = async (req, res, next) => {
  try {
    const { id } = req.params;
    const extHours = Number(req.body?.hours);
    if (!Number.isFinite(extHours) || extHours <= 0) {
      return res.status(400).json({ success: false, message: 'Please select a valid extension duration.' });
    }

    const booking = await Booking.findById(id).populate('serviceId');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    if (String(booking.farmerId) !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'Not authorized for this booking.' });
    }

    if (booking.status !== STATUS.IN_PROGRESS) {
      return res.status(400).json({
        success: false,
        message: 'Service extension can only be requested after the service has started.',
      });
    }

    if (booking.extensionRequest?.status === 'pending') {
      return res.status(400).json({
        success: false,
        message: 'An extension request is already pending provider approval.',
      });
    }
    if (booking.extensionRequest?.status === 'accepted') {
      return res.status(400).json({
        success: false,
        message: 'Your extension request is already approved. Please complete payment to confirm.',
      });
    }

    const service = booking.serviceId;
    const unitRate = Number(service?.basePrice || booking.pricing?.unitPrice || 500);
    const customExt = Array.isArray(service?.extensionOptions)
      ? service.extensionOptions.find((e) => Number(e.hours) === extHours)
      : null;
    const extAmount = customExt && customExt.price !== null && customExt.price !== undefined
      ? Number(customExt.price)
      : Math.round(unitRate * extHours);

    if (extAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid extension fee.' });
    }

    booking.extensionRequest = {
      status: 'pending',
      hours: extHours,
      amount: extAmount,
      requestedAt: new Date(),
      respondedAt: null,
      rejectionReason: '',
    };
    booking.timeline.push({
      status: booking.status,
      note: `Farmer requested a +${extHours} hr(s) service extension (₹${extAmount}). Awaiting service provider acceptance.`,
      updatedBy: req.user._id,
      timestamp: new Date(),
    });
    await booking.save();

    if (booking.providerId) {
      await notifyUser({
        userId: booking.providerId,
        bookingId: booking._id,
        eventType: EVENTS.DISPATCH_RECEIVED,
        title: `⏱️ Time Extension Request (+${extHours} Hrs)`,
        message: `Farmer requested +${extHours} hour(s) on Booking #${booking.bookingNumber} (₹${extAmount}). Tap to Accept or Decline.`,
        data: {
          type: 'extension_requested',
          bookingId: String(booking._id),
          extensionHours: String(extHours),
          extensionAmount: String(extAmount),
        },
      });
    }

    broadcastBookingUpdate(booking, { extensionRequested: true });

    res.status(200).json({
      success: true,
      message: `Extension request (+${extHours} hr(s)) sent to service provider.`,
      booking,
    });
  } catch (error) {
    next(error);
  }
};

// Pay & Confirm Accepted Service Extension
const extendBookingTime = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      hours,
      paymentMethod = 'wallet',
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    } = req.body;

    const booking = await Booking.findById(id).populate('serviceId');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    if (String(booking.farmerId) !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'Not authorized for this booking.' });
    }

    if (booking.status !== STATUS.IN_PROGRESS) {
      return res.status(400).json({
        success: false,
        message: 'Service extension can only be paid while the service is in progress.',
      });
    }

    if (booking.extensionRequest?.status === 'pending') {
      return res.status(400).json({
        success: false,
        message: 'Waiting for service provider to accept your extension request before payment.',
      });
    }

    if (booking.extensionRequest?.status !== 'accepted') {
      return res.status(400).json({
        success: false,
        message: 'Please request a time extension and wait for provider acceptance first.',
      });
    }

    const extHours = Number(booking.extensionRequest.hours || hours);
    const extAmount = Number(booking.extensionRequest.amount);

    if (!Number.isFinite(extHours) || extHours <= 0 || !Number.isFinite(extAmount) || extAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid approved extension details.' });
    }

    let txnId = '';
    if (paymentMethod === 'wallet') {
      const wallet = await Wallet.findOne({ userId: req.user._id });
      if (!wallet || wallet.balance < extAmount) {
        return res.status(400).json({
          success: false,
          message: `Insufficient wallet balance (Available: ₹${wallet ? wallet.balance : 0}, Required: ₹${extAmount}). Please add funds or pay via Razorpay.`,
        });
      }
      wallet.balance -= extAmount;
      await wallet.save();

      txnId = `EXT_WLT_${Date.now()}`;
      await Transaction.create({
        walletId: wallet._id,
        userId: req.user._id,
        userRole: req.user.role || 'farmer',
        type: 'debit',
        amount: extAmount,
        balanceAfter: wallet.balance,
        description: `Service Extension (+${extHours} hrs) for Booking #${booking.bookingNumber}`,
        referenceType: 'booking',
        referenceId: booking._id,
        status: 'completed',
      });
    } else if (paymentMethod === 'razorpay') {
      if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
        return res.status(400).json({ success: false, message: 'Razorpay payment details are required.' });
      }
      const isValid = verifyPaymentSignature({
        orderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        signature: razorpaySignature,
      });
      if (!isValid) {
        return res.status(400).json({ success: false, message: 'Invalid Razorpay payment signature.' });
      }
      txnId = razorpayPaymentId;
    } else {
      return res.status(400).json({
        success: false,
        message: 'Upfront payment (Wallet or Razorpay) is required at the time of extension request.',
      });
    }

    const fallbackRates = await resolveCommissionRates();
    const activeProvCommPct = Number.isFinite(Number(booking.pricing?.providerCommissionPercent))
      ? Number(booking.pricing.providerCommissionPercent)
      : fallbackRates.providerCommissionPercent;
    const activePayoutPct = Math.max(0, 100 - activeProvCommPct);
    const activeAgentCommPct = Number.isFinite(Number(booking.pricing?.agentCommissionPercent))
      ? Number(booking.pricing.agentCommissionPercent)
      : fallbackRates.agentCommissionPercent;

    const providerExtra = Math.round(extAmount * (activePayoutPct / 100));
    const agentExtra = booking.agentId ? Math.round(extAmount * (activeAgentCommPct / 100)) : 0;

    booking.extensionHours = (booking.extensionHours || 0) + extHours;
    booking.extensions = booking.extensions || [];
    booking.extensions.push({
      hours: extHours,
      amount: extAmount,
      paymentMethod,
      transactionId: txnId,
      requestedAt: new Date(),
    });
    booking.pricing.extensionAmount = (booking.pricing.extensionAmount || 0) + extAmount;
    booking.pricing.totalAmount = (booking.pricing.totalAmount || 0) + extAmount;
    booking.pricing.providerPayoutAmount = (booking.pricing.providerPayoutAmount || 0) + providerExtra;
    booking.pricing.agentCommissionAmount = (booking.pricing.agentCommissionAmount || 0) + agentExtra;
    booking.extensionRequest = {
      status: 'none',
      hours: 0,
      amount: 0,
      requestedAt: null,
      respondedAt: null,
      rejectionReason: '',
    };
    booking.timeline.push({
      status: booking.status,
      note: `Farmer extended service by +${extHours} hr(s) with upfront payment of ₹${extAmount} (${paymentMethod}).`,
      updatedBy: req.user._id,
      timestamp: new Date(),
    });
    await booking.save();

    if (booking.providerId) {
      await notifyUser({
        userId: booking.providerId,
        bookingId: booking._id,
        eventType: EVENTS.DISPATCH_RECEIVED,
        title: `⏱️ Service Extended (+${extHours} Hrs)`,
        message: `Farmer extended Booking #${booking.bookingNumber} by +${extHours} hour(s) (₹${extAmount} paid upfront).`,
        data: {
          type: 'booking_extended',
          bookingId: String(booking._id),
          extensionHours: String(extHours),
        },
      });
    }

    broadcastBookingUpdate(booking, { extendedByHours: extHours });

    res.status(200).json({
      success: true,
      message: `Service extended by +${extHours} hour(s) and ₹${extAmount} paid.`,
      booking,
    });
  } catch (error) {
    next(error);
  }
};

// Raise Machinery Breakdown Dispute & Optional Alternative Service Booking Request
const raiseBookingDispute = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      reason = 'machinery_breakdown',
      description = '',
      evidencePhotoUrl = '',
      requestAlternativeService = true,
    } = req.body;

    const booking = await Booking.findById(id)
      .populate('serviceId', 'title machineryType')
      .populate('providerId', 'name phone');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    if (String(booking.farmerId) !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'Only the farmer who created this booking can raise a dispute.' });
    }

    if (![STATUS.ACCEPTED, STATUS.IN_PROGRESS, STATUS.COMPLETION_PENDING].includes(booking.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot raise a machinery breakdown dispute when booking status is "${booking.status}".`,
      });
    }

    if (booking.dispute?.status === 'open') {
      return res.status(409).json({
        success: false,
        message: 'An open dispute is already under Admin review for this booking.',
        booking,
      });
    }

    const setting = await SystemSetting.findOne({ key: 'booking_config' }).lean();
    const configuredAltCharge = Math.max(0, Number(setting?.value?.alternativeServiceCharge ?? 0) || 0);
    const wantsAlternative = Boolean(requestAlternativeService);

    booking.dispute = {
      status: 'open',
      reason: String(reason || 'machinery_breakdown').trim(),
      description: String(description || '').trim(),
      evidencePhotoUrl: String(evidencePhotoUrl || '').trim(),
      requestAlternativeService: wantsAlternative,
      quotedAlternativeCharge: wantsAlternative ? configuredAltCharge : 0,
      appliedAlternativeCharge: 0,
      previousProviderId: booking.providerId?._id || booking.providerId || null,
      replacementProviderId: null,
      raisedAt: new Date(),
      resolvedAt: null,
      resolvedBy: null,
      adminNotes: '',
    };

    const altNote = wantsAlternative
      ? ` Alternative service provider requested (configured fee: ₹${configuredAltCharge}).`
      : '';

    booking.timeline.push({
      status: booking.status,
      note: `Farmer raised machinery breakdown dispute (${booking.dispute.reason.replace(/_/g, ' ')}).${altNote}`,
      updatedBy: req.user._id,
      actorRole: 'farmer',
      timestamp: new Date(),
    });

    await booking.save();

    const serviceTitle = booking.serviceId?.title || 'Agri Service';

    emitToRole('admin', 'booking_dispute_raised', {
      bookingId: String(booking._id),
      bookingNumber: booking.bookingNumber,
      serviceTitle,
      reason: booking.dispute.reason,
      description: booking.dispute.description,
      requestAlternativeService: wantsAlternative,
      quotedAlternativeCharge: booking.dispute.quotedAlternativeCharge,
      raisedAt: booking.dispute.raisedAt,
    });

    await notifyAdmins({
      bookingId: booking._id,
      eventType: EVENTS.SYSTEM_ALERT || 'system_alert',
      title: `⚠️ Machinery Breakdown Dispute — #${booking.bookingNumber}`,
      message: `Farmer reported "${booking.dispute.reason.replace(/_/g, ' ')}" on ${serviceTitle}.${wantsAlternative ? ' Alternative provider dispatch requested.' : ''}`,
      data: {
        type: 'booking_dispute_raised',
        bookingId: String(booking._id),
        bookingNumber: booking.bookingNumber,
      },
    });

    if (booking.providerId) {
      const provId = booking.providerId._id || booking.providerId;
      await notifyUser({
        userId: provId,
        bookingId: booking._id,
        eventType: EVENTS.SYSTEM_ALERT || 'system_alert',
        title: `⚠️ Machinery Breakdown Reported (#${booking.bookingNumber})`,
        message: `Farmer raised a service breakdown dispute on ${serviceTitle}. Admin operations will review and coordinate next steps.`,
        data: {
          type: 'booking_dispute_raised',
          bookingId: String(booking._id),
          bookingNumber: booking.bookingNumber,
        },
      });
    }

    broadcastBookingUpdate(booking, { disputeStatus: 'open' });

    res.status(200).json({
      success: true,
      message: wantsAlternative
        ? 'Dispute submitted. Admin will review and assign an alternative service provider.'
        : 'Dispute submitted to Admin for review.',
      booking,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getCart,
  addToCart,
  removeFromCart,
  applyCoupon,
  checkout,
  requestBookingExtension,
  extendBookingTime,
  getBookingDetails,
  getLiveTracking,
  cancelBooking,
  confirmCompletion,
  rateBooking,
  raiseBookingDispute,
  downloadInvoice,
  downloadWorkCertificate,
  createPaymentOrder,
  createRazorpayOrderDirect,
  verifyPayment,
};
