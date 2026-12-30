(function installSecureFetch() {
    document.documentElement.classList.remove('no-js');
    function revealBrandAssets() {
        document.querySelectorAll('.brand-logo-image, .clock-image').forEach(image => {
            const reveal = () => {
                if (image.naturalWidth > 0) {
                    image.classList.add('is-ready');
                    image.parentElement?.classList.add('has-image');
                }
            };
            if (image.complete && image.naturalWidth > 0) reveal();
            image.addEventListener('load', reveal, { once: true });
            image.addEventListener('error', () => image.remove(), { once: true });
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', revealBrandAssets, { once: true });
    else revealBrandAssets();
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
            if (input) {
                const isHidden = input.type === 'password';
                input.type = isHidden ? 'text' : 'password';
                toggle.setAttribute('aria-label', isHidden ? 'Hide password' : 'Show password');
                toggle.textContent = isHidden ? 'Hide' : 'Show';
            }
            return;
        }

        const menuToggle = event.target.closest('.admin-menu-toggle');
        if (menuToggle) {
            const sidebar = document.querySelector('.admin-sidebar');
            const backdrop = document.querySelector('.admin-drawer-backdrop');
            const open = sidebar?.classList.toggle('is-open');
            backdrop?.classList.toggle('is-open', Boolean(open));
            menuToggle.setAttribute('aria-expanded', String(Boolean(open)));
            backdrop?.setAttribute('aria-hidden', String(!open));
            return;
        }

        if (event.target.closest('.admin-drawer-backdrop.is-open')) {
            document.querySelector('.admin-sidebar')?.classList.remove('is-open');
            event.target.classList.remove('is-open');
            document.querySelector('.admin-menu-toggle')?.setAttribute('aria-expanded', 'false');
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

