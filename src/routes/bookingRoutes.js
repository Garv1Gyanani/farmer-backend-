const express = require('express');
const router = express.Router();
const {
  getCart,
  addToCart,
  removeFromCart,
  applyCoupon,
  checkout,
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
  requestBookingExtension,
  extendBookingTime,
} = require('../controllers/bookingController');
const { protect } = require('../middleware/authMiddleware');

router.use(protect);

router.get('/cart', getCart);
router.post('/cart', addToCart);
router.delete('/cart/:itemId', removeFromCart);
router.post('/cart/apply-coupon', applyCoupon);
router.post('/create-razorpay-order', createRazorpayOrderDirect);
router.post('/checkout', checkout);
router.get('/:id', getBookingDetails);
router.get('/:id/invoice', downloadInvoice);
router.get('/:id/certificate', downloadWorkCertificate);
router.get('/:id/tracking', getLiveTracking);
router.post('/:id/payment/order', createPaymentOrder);
router.post('/:id/payment/verify', verifyPayment);
router.post('/:id/cancel', cancelBooking);
router.post('/:id/confirm-completion', confirmCompletion);
router.post('/:id/extend/request', requestBookingExtension);
router.post('/:id/extend/pay', extendBookingTime);
router.post('/:id/extend', extendBookingTime);
router.post('/:id/rate', rateBooking);
router.post('/:id/dispute', raiseBookingDispute);

module.exports = router;
