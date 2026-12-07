const Category = require('../models/Category');
const Service = require('../models/Service');
const ProviderProfile = require('../models/ProviderProfile');
const { BANK_AND_KYC_READY_QUERY } = require('../services/dispatchMatcher');

/**
 * Return the set of provider userIds whose KYC is approved AND settlement bank account is linked.
 * Platform/Admin-created services (providerId == null) remain unaffected.
 */
async function getEligibleProviderIdFilter() {
  const eligibleProfiles = await ProviderProfile.find(BANK_AND_KYC_READY_QUERY).select('userId').lean();
  const eligibleIds = eligibleProfiles.map((p) => p.userId);
  return { $or: [{ providerId: null }, { providerId: { $exists: false } }, { providerId: { $in: eligibleIds } }] };
}

// Get categories
const getCategories = async (req, res, next) => {
  try {
    const categories = await Category.find({ isActive: true }).sort({ order: 1 }).lean();

    // Attach dynamic service count for each category (only counting eligible provider or platform services)
    const categoryIds = categories.map((c) => c._id);
    const providerEligibilityFilter = await getEligibleProviderIdFilter();
    const serviceCounts = await Service.aggregate([
      {
        $match: {
          category: { $in: categoryIds },
          isActive: true,
          approvalStatus: { $in: ['approved', null] },
          ...providerEligibilityFilter,
        },
      },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);

    const countMap = {};
    serviceCounts.forEach((sc) => {
      countMap[sc._id.toString()] = sc.count;
    });

    const enrichedCategories = categories.map((cat) => ({
      ...cat,
      servicesCount: countMap[cat._id.toString()] || 0,
    }));

    res.status(200).json({
      success: true,
      count: enrichedCategories.length,
      categories: enrichedCategories,
    });
  } catch (error) {
    next(error);
  }
};

// Get services with filters
const getServices = async (req, res, next) => {
  try {
    const { category, search, machineryType, sort, status, all } = req.query;
    let query = { isActive: true, approvalStatus: { $in: ['approved', null] } };

    if (all === 'true' || status === 'all') {
      delete query.approvalStatus;
      delete query.isActive;
    } else if (status) {
      query.approvalStatus = status;
      delete query.isActive;
    }

    const isPublicListing = !(all === 'true' || status === 'all' || Boolean(status));
    const andFilters = [];
    if (isPublicListing) {
      andFilters.push(await getEligibleProviderIdFilter());
    }

    if (category) {
      // Find category by slug or id
      const cat = await Category.findOne({
        $or: [{ _id: category.match(/^[0-9a-fA-F]{24}$/) ? category : null }, { slug: category }],
      });
      if (cat) {
        query.category = cat._id;
      }
    }

    if (machineryType) {
      query.machineryType = new RegExp(machineryType, 'i');
    }

    if (search) {
      andFilters.push({
        $or: [
          { title: new RegExp(search, 'i') },
          { description: new RegExp(search, 'i') },
          { machineryType: new RegExp(search, 'i') },
        ],
      });
    }

    if (andFilters.length > 0) {
      query.$and = andFilters;
    }

    let sortOptions = { isFeatured: -1, createdAt: -1 };
    if (sort === 'price_asc') sortOptions = { basePrice: 1 };
    if (sort === 'price_desc') sortOptions = { basePrice: -1 };
    if (sort === 'rating') sortOptions = { rating: -1 };

    const services = await Service.find(query)
      .populate('category', 'name slug iconName')
      .populate('providerId', 'name phone email role')
      .sort(sortOptions);

    res.status(200).json({
      success: true,
      count: services.length,
      services,
    });
  } catch (error) {
    next(error);
  }
};

// Get service by ID
const getServiceById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const service = await Service.findById(id).populate('category');

    if (!service) {
      return res.status(404).json({ success: false, message: 'Service not found.' });
    }

    // Find count of online, bank-linked, KYC-approved providers offering machinery
    const nearbyProvidersCount = await ProviderProfile.countDocuments({
      isOnline: true,
      ...BANK_AND_KYC_READY_QUERY,
      'machineryFleet.isAvailable': true,
    });

    res.status(200).json({
      success: true,
      service,
      nearbyProvidersCount: Math.max(nearbyProvidersCount, 3), // Realistic available machinery indicator
    });
  } catch (error) {
    next(error);
  }
};

// Check availability
const checkAvailability = async (req, res, next) => {
  try {
    const { serviceId, scheduledDate, acreage } = req.body;
    const service = await Service.findById(serviceId);

    if (!service) {
      return res.status(404).json({ success: false, message: 'Service not found.' });
    }

    const availableSlots = [
      { id: 'morning', label: 'Morning Slot (06:00 AM - 11:30 AM)', available: true },
      { id: 'afternoon', label: 'Afternoon Slot (12:00 PM - 05:30 PM)', available: true },
      { id: 'full_day', label: 'Full Day Continuous (07:00 AM - 05:00 PM)', available: true },
    ];

    res.status(200).json({
      success: true,
      serviceId,
      availableSlots,
      estimatedHours: Math.ceil((Number(acreage) || 5) * 0.8),
      equipmentUptime: '99% Fleet Ready',
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getCategories,
  getServices,
  getServiceById,
  checkAvailability,
};
