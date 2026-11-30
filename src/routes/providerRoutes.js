const express = require('express');
const router = express.Router();
const {
  getProviderDashboard,
  toggleOnlineStatus,
  getFleet,
  addMachinery,
  getJobs,
  acceptJob,
  rejectJob,
  updateJobStatus,
  verifyStartOtp,
  completeJob,
  verifyCompletionOtp,
  getEarnings,
  requestPayout,
  getReviews,
  getDemandHeatmap,
  uploadProviderKyc,
  submitProviderOnboarding,
  submitKycDocumentsLater,
  saveBankDetails,
  createProviderService,
  getMyServices,
  deleteProviderService,
  respondExtensionRequest,
  updateJobLiveLocation,
} = require('../controllers/providerController');
const { protect } = require('../middleware/authMiddleware');
const upload = require('../middleware/uploadMiddleware');

router.use(protect);

router.post('/onboarding', submitProviderOnboarding);
router.post('/kyc/submit-docs', submitKycDocumentsLater);
router.post('/bank-details', saveBankDetails);
router.get('/my-services', getMyServices);
router.post('/services', createProviderService);
router.delete('/services/:id', deleteProviderService);
router.get('/dashboard', getProviderDashboard);
router.post('/toggle-online', toggleOnlineStatus);
router.get('/fleet', getFleet);
router.post('/fleet', addMachinery);
router.get('/jobs', getJobs);
router.get('/demand-map', getDemandHeatmap);
router.post('/kyc/upload', upload.single('document'), uploadProviderKyc);
router.post('/jobs/:bookingId/accept', acceptJob);
router.post('/jobs/:bookingId/reject', rejectJob);
router.put('/jobs/:bookingId/status', updateJobStatus);
router.post('/jobs/:bookingId/verify-otp', verifyStartOtp);
router.post('/jobs/:bookingId/verify-start-otp', verifyStartOtp);
router.post('/jobs/:bookingId/complete', completeJob);
router.post('/jobs/:bookingId/location', updateJobLiveLocation);
router.post('/jobs/:bookingId/extension/respond', respondExtensionRequest);
router.post('/jobs/:bookingId/verify-completion-otp', verifyCompletionOtp);
router.get('/earnings', getEarnings);
router.post('/earnings/withdraw', requestPayout);
router.get('/reviews', getReviews);

module.exports = router;
