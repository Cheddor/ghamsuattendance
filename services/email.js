async function sendEmail() {
    const error = new Error('Email delivery is paused.');
    error.code = 'EMAIL_DELIVERY_PAUSED';
    throw error;
}

module.exports = { sendEmail };
