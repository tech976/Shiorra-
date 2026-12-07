/* Mobile menu drawer — wired the same way on every storefront page.
   Markup: views/partials/mobile-nav.ejs. Opener: the header's #navToggle
   (every page's header has one). Closes on the X, the backdrop, Esc, any
   link inside, and when the window grows past the mobile breakpoint. */
(() => {
    const drawer = document.getElementById('mobileNav');
    const backdrop = document.querySelector('.mnav-backdrop');
    if (!drawer || !backdrop) return;

    const html = document.documentElement;
    const mq = window.matchMedia('(max-width: 980px)');
    const toggles = () => Array.from(document.querySelectorAll('#navToggle, [data-mnav-open]'));
    let lastFocus = null;

    const setExpanded = (v) => toggles().forEach((t) => {
        t.setAttribute('aria-expanded', String(v));
        t.setAttribute('aria-controls', 'mobileNav');
    });

    const open = () => {
        if (drawer.classList.contains('is-open')) return;
        lastFocus = document.activeElement;
        drawer.classList.add('is-open');
        backdrop.classList.add('is-open');
        drawer.setAttribute('aria-hidden', 'false');
        html.classList.add('mnav-lock');
        setExpanded(true);
        if (window.lenis && typeof window.lenis.stop === 'function') window.lenis.stop();
        const close = drawer.querySelector('.mnav__close');
        if (close) setTimeout(() => close.focus({ preventScroll: true }), 60);
    };

    const close = (restoreFocus = true) => {
        if (!drawer.classList.contains('is-open')) return;
        drawer.classList.remove('is-open');
        backdrop.classList.remove('is-open');
        drawer.setAttribute('aria-hidden', 'true');
        html.classList.remove('mnav-lock');
        setExpanded(false);
        if (window.lenis && typeof window.lenis.start === 'function') window.lenis.start();
        if (restoreFocus && lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus({ preventScroll: true });
    };

    setExpanded(false);

    // Capture phase + stopImmediatePropagation: some pages still carry an
    // older inline handler on #navToggle; this keeps exactly one menu.
    document.addEventListener('click', (e) => {
        const opener = e.target.closest('#navToggle, [data-mnav-open]');
        if (opener) {
            e.preventDefault();
            e.stopImmediatePropagation();
            drawer.classList.contains('is-open') ? close() : open();
            return;
        }
        if (e.target.closest('[data-mnav-close]')) { e.preventDefault(); close(); return; }
        // A link inside the drawer: let it navigate, just close the drawer
        // (matters for same-page anchors).
        if (e.target.closest('#mobileNav a')) close(false);
    }, true);

    document.addEventListener('keydown', (e) => {
        if (!drawer.classList.contains('is-open')) return;
        if (e.key === 'Escape') { close(); return; }
        if (e.key !== 'Tab') return;
        // Keep keyboard focus inside the open drawer.
        const f = Array.from(drawer.querySelectorAll('a[href], button:not([disabled])')).filter((el) => el.offsetParent !== null);
        if (!f.length) return;
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });

    const onBp = () => { if (!mq.matches) close(false); };
    if (mq.addEventListener) mq.addEventListener('change', onBp); else mq.addListener(onBp);

    // Back/forward cache: never come back to a page with the drawer open.
    window.addEventListener('pageshow', () => close(false));
})();
