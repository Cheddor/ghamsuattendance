const form = document.getElementById('adminLoginForm');
const emailInput = document.getElementById('adminEmail');
const passwordInput = document.getElementById('adminPassword');
const messageBox = document.getElementById('messageBox');
const submitButton = form.querySelector('button[type="submit"]');

function setFieldError(id, message) {
    const error = document.getElementById(id);
    error.textContent = message;
    error.previousElementSibling?.classList.toggle('has-error', Boolean(message));
}

form.addEventListener('submit', async event => {
    event.preventDefault();
    const email = emailInput.value.trim();
    const password = passwordInput.value;
    setFieldError('adminEmailError', emailInput.validity.valid && email ? '' : 'Enter a valid administrator email.');
    setFieldError('adminPasswordError', password ? '' : 'Enter your password.');
    if (!emailInput.validity.valid || !email || !password) return;

    submitButton.disabled = true;
    submitButton.classList.add('is-loading');
    messageBox.hidden = true;
    try {
        const response = await fetch('/api/admin-login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
        });
        const result = await response.json();

        if (result.success) {
            window.location.href = 'admin.html';
        } else {
            messageBox.hidden = false;
            messageBox.className = 'login-message is-error';
            messageBox.textContent = result.message;
        }
    } catch (error) {
        messageBox.hidden = false;
        messageBox.className = 'login-message is-error';
        messageBox.textContent = 'Network error. Please try again.';
    } finally {
        submitButton.disabled = false;
        submitButton.classList.remove('is-loading');
    }
});
