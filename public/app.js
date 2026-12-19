(function installSecureFetch() {
    document.documentElement.classList.remove('no-js');
    const originalFetch = window.fetch.bind(window);
    const mutatingMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

    function csrfToken() {
        const item = document.cookie.split('; ').find(value => value.startsWith('ghamsu_csrf='));
        return item ? decodeURIComponent(item.slice('ghamsu_csrf='.length)) : '';
    }

    window.fetch = function secureFetch(input, init = {}) {
        const requestUrl = typeof input === 'string' ? new URL(input, window.location.href) : new URL(input.url);
        const method = (init.method || (typeof input !== 'string' ? input.method : 'GET')).toUpperCase();
        if (requestUrl.origin === window.location.origin && mutatingMethods.has(method)) {
            const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined));
            if (!headers.has('x-csrf-token')) headers.set('x-csrf-token', csrfToken());
            init.headers = headers;
        }
        return originalFetch(input, init).catch(error => {
            let live = document.getElementById('app-live-region');
            if (!live) {
                live = document.createElement('div');
                live.id = 'app-live-region';
                live.className = 'sr-only';
                live.setAttribute('role', 'alert');
                document.body.appendChild(live);
            }
            live.textContent = 'The request could not be completed. Check your connection and try again.';
            throw error;
        });
    };

    document.addEventListener('click', (event) => {
        const toggle = event.target.closest('[data-toggle-password]');
        if (toggle) {
            const input = document.getElementById(toggle.dataset.togglePassword);
            if (input) input.type = input.type === 'password' ? 'text' : 'password';
            return;
        }

        const navigation = event.target.closest('[data-href]');
        if (navigation) {
            window.location.assign(navigation.dataset.href);
            return;
        }

        const action = event.target.closest('[data-action]')?.dataset.action;
        if (action === 'logout' && typeof window.logout === 'function') window.logout();
    });
}());
