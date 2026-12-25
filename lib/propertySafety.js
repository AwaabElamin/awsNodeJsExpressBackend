const mongoose = require('mongoose');

function models() {
    return {
        Property: require('../propertyManagement/models/Property'),
        User: require('../propertyManagement/models/User'),
    };
}

exports.getMessageTarget = async (id) => {
    const { Property } = models();
    return Property.findOne({
        _id: id, status: { $in: ['شاغر', 'Vacant'] }, moderation_hidden: { $ne: true }
    }).select('_id name').lean();
};

exports.getContactTarget = async (id, account) => {
    const { Property, User } = models();
    const property = await Property.findOne({
        _id: id, status: { $in: ['شاغر', 'Vacant'] }, moderation_hidden: { $ne: true }
    }).lean();
    if (!property) return null;
    const user = await User.findOne({ email: account.email }).select('_id').lean();
    const owns = user && (String(property.owner_id || '') === String(user._id) ||
        (property.ownerships || []).some(owner => String(owner.ownerId) === String(user._id)));
    return { ownerId: owns ? account._id : undefined };
};

exports.getByIdAdmin = async (id) => {
    const { Property } = models();
    return Property.findById(id).lean();
};

exports.photoUrls = async (property) => {
    const { formatImages } = require('../propertyManagement/services/propertyImages');
    return (await formatImages(property)).imageUrls;
};

exports.setHiddenByIdAdmin = async (id, hidden, session) => {
    const { Property } = models();
    if (Property.db.getClient() !== mongoose.connection.getClient()) {
        throw new Error('Property moderation requires a shared database client.');
    }
    const result = await Property.updateOne({ _id: id }, { $set: { moderation_hidden: hidden } }, { session });
    if (!result.matchedCount) throw new Error('The property is no longer available.');
};
