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
  getVerificationHistory,
  getAdminProfile,
  updateAdminProfile,
  getRazorpaySettings,
  updateRazorpaySettings,
  getBookingConfig,
  updateBookingConfig,
  sendAdminNotification,
  previewAdminNotificationRecipients,
  getAdminNotificationHistory,
  getReferralAnalytics,
  getRoleAnalytics,
  getStaffList,
  createStaffMember,
  updateStaffMember,
  deleteStaffMember,
} = require('../controllers/adminController');
const {
  protect,
  authorize,
  requirePermission,
  auditAdminMutations,
} = require('../middleware/authMiddleware');

// Allow Superadmin ('admin') and RBAC Staff ('staff'), and auto-record all mutations in AuditLog
router.use(protect, authorize('admin', 'staff'), auditAdminMutations);

router.get('/kpis', getDashboardKpis);
router.get('/profile', getAdminProfile);
router.put('/profile', updateAdminProfile);
router.get('/settings/razorpay', requirePermission('settings'), getRazorpaySettings);
router.put('/settings/razorpay', requirePermission('settings'), updateRazorpaySettings);
router.get('/settings/booking-config', getBookingConfig);
router.put('/settings/booking-config', requirePermission('settings'), updateBookingConfig);

// Staff & Access Role Management
router.get('/staff', requirePermission('staff_management'), getStaffList);
router.post('/staff', requirePermission('staff_management'), createStaffMember);
router.put('/staff/:id', requirePermission('staff_management'), updateStaffMember);
router.delete('/staff/:id', requirePermission('staff_management'), deleteStaffMember);

// Broadcast, Location/Sector Targeted & Direct Push Notifications
router.post('/notifications/preview', requirePermission('notifications'), previewAdminNotificationRecipients);
router.post('/notifications/send', requirePermission('notifications'), sendAdminNotification);
router.get('/notifications/history', requirePermission('notifications'), getAdminNotificationHistory);

// Cross-role & Referral Analytics
router.get('/analytics/roles', requirePermission('dashboard'), getRoleAnalytics);
router.get('/referrals/analytics', requirePermission('agents', 'dashboard'), getReferralAnalytics);

router.get('/verification/queue', requirePermission('verification'), getVerificationQueue);
router.get('/verification/history', requirePermission('verification'), getVerificationHistory);
router.put('/verification/:userRole/:targetId', requirePermission('verification'), processVerification);
router.get('/farmers', getFarmersList);
router.post('/farmers', requirePermission('farmers'), createFarmer);
router.put('/farmers/:id', requirePermission('farmers'), updateFarmer);
router.get('/farmers/:id/dossier', requirePermission('farmers'), getFarmerDossier);
router.post('/farmers/:id/parcels', requirePermission('farmers'), addFarmerParcel);
router.delete('/farmers/:id/parcels/:parcelId', requirePermission('farmers'), deleteFarmerParcel);
router.post('/farmers/:id/wallet/credit', requirePermission('farmers', 'finance'), creditFarmerWallet);
router.get('/agents', getAgentsList);
router.post('/agents', requirePermission('agents'), createAgent);
router.put('/agents/:id', requirePermission('agents'), updateAgent);
router.post('/agents/:id/wallet/credit', requirePermission('agents', 'finance'), creditAgentWallet);
router.get('/providers', getProvidersList);
router.post('/providers', requirePermission('providers'), createProvider);
router.put('/providers/:id', requirePermission('providers'), updateProvider);
router.put('/users/:userId/status', requirePermission('farmers', 'agents', 'providers', 'verification'), toggleUserStatus);
router.get('/bookings', getAllBookings);
router.put('/bookings/:id/assign-provider', requirePermission('bookings'), assignBookingProvider);
router.put('/bookings/:id/dispute', requirePermission('bookings'), resolveBookingDispute);
router.get('/payouts', requirePermission('finance'), getPayoutRequests);
router.put('/payouts/:payoutId', requirePermission('finance'), processPayoutRequest);
router.get('/transactions', requirePermission('finance'), getAllTransactions);
router.get('/commissions', requirePermission('finance', 'agents'), getCommissionRecords);
router.post('/commissions/vest-now', requirePermission('finance'), triggerCommissionVesting);
router.post('/services', requirePermission('catalog'), createOrUpdateService);
router.put('/services/:id', requirePermission('catalog'), createOrUpdateService);
router.put('/services/:id/approval', requirePermission('catalog', 'verification'), reviewServiceApproval);
router.delete('/services/:id', requirePermission('catalog'), deleteService);
router.post('/categories', requirePermission('catalog'), createOrUpdateCategory);
router.put('/categories/:id', requirePermission('catalog'), createOrUpdateCategory);
router.delete('/categories/:id', requirePermission('catalog'), deleteCategory);
router.get('/audit-logs', requirePermission('audit_logs'), getAuditLogs);

module.exports = router;
