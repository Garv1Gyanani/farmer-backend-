const express = require('express');
const router = express.Router();
const {
  getDashboardKpis,
  getVerificationQueue,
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
  getVerificationHistory,
  getAdminProfile,
  updateAdminProfile,
  getRazorpaySettings,
  updateRazorpaySettings,
  getBookingConfig,
  updateBookingConfig,
  sendAdminNotification,
  getAdminNotificationHistory,
  getReferralAnalytics,
  getRoleAnalytics,
} = require('../controllers/adminController');
const { protect, authorize } = require('../middleware/authMiddleware');

// Secure all admin routes to Admin role only
router.use(protect, authorize('admin'));

router.get('/kpis', getDashboardKpis);
router.get('/profile', getAdminProfile);
router.put('/profile', updateAdminProfile);
router.get('/settings/razorpay', getRazorpaySettings);
router.put('/settings/razorpay', updateRazorpaySettings);
router.get('/settings/booking-config', getBookingConfig);
router.put('/settings/booking-config', updateBookingConfig);

// Broadcast & Direct Push Notifications
router.post('/notifications/send', sendAdminNotification);
router.get('/notifications/history', getAdminNotificationHistory);

// Cross-role & Referral Analytics
router.get('/analytics/roles', getRoleAnalytics);
router.get('/referrals/analytics', getReferralAnalytics);

router.get('/verification/queue', getVerificationQueue);
router.get('/verification/history', getVerificationHistory);
router.put('/verification/:userRole/:targetId', processVerification);
router.get('/farmers', getFarmersList);
router.post('/farmers', createFarmer);
router.put('/farmers/:id', updateFarmer);
router.get('/farmers/:id/dossier', getFarmerDossier);
router.post('/farmers/:id/parcels', addFarmerParcel);
router.delete('/farmers/:id/parcels/:parcelId', deleteFarmerParcel);
router.post('/farmers/:id/wallet/credit', creditFarmerWallet);
router.get('/agents', getAgentsList);
router.post('/agents', createAgent);
router.put('/agents/:id', updateAgent);
router.post('/agents/:id/wallet/credit', creditAgentWallet);
router.get('/providers', getProvidersList);
router.post('/providers', createProvider);
router.put('/providers/:id', updateProvider);
router.put('/users/:userId/status', toggleUserStatus);
router.get('/bookings', getAllBookings);
router.put('/bookings/:id/assign-provider', assignBookingProvider);
router.get('/payouts', getPayoutRequests);
router.put('/payouts/:payoutId', processPayoutRequest);
router.get('/transactions', getAllTransactions);
router.get('/commissions', getCommissionRecords);
router.post('/commissions/vest-now', triggerCommissionVesting);
router.post('/services', createOrUpdateService);
router.put('/services/:id', createOrUpdateService);
router.put('/services/:id/approval', reviewServiceApproval);
router.delete('/services/:id', deleteService);
router.post('/categories', createOrUpdateCategory);
router.put('/categories/:id', createOrUpdateCategory);
router.delete('/categories/:id', deleteCategory);
router.get('/audit-logs', getAuditLogs);

module.exports = router;
