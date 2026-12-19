const validatePassword = (req, res, next) => {
    const { newPassword } = req.body;
    
    // Regex: 1 Lowercase, 1 Uppercase, 1 Number, 1 Special Char, Min 8 Chars
    const complexityRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
    
    if (!complexityRegex.test(newPassword)) {
        return res.status(400).json({ 
            error: "Password must contain at least 8 characters, including an uppercase letter, a lowercase letter, a number, and a special character." 
        });
    }
    next();
};

module.exports = validatePassword;