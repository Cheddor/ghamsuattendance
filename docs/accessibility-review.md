# Accessibility review record

## Automated checks completed

- Every HTML page declares a language, viewport, and document title.
- Static images have alternative text.
- Inline `onclick` handlers are rejected by the accessibility smoke test.
- Keyboard focus visibility, disabled controls, reduced motion, and mobile overflow behavior are defined in `public/app.css`.
- Network failures are announced through an assertive live region in `public/app.js`.

## Manual screen-reader pass

Run this checklist after deploying to the actual browser/device combination used by the congregation. The repository cannot launch or certify a screen reader inside CI.

1. Use Windows Narrator or NVDA with keyboard-only navigation.
2. Confirm every form label is announced before its field and validation messages are announced after submission.
3. Confirm the dashboard's live status, check-in count, success, and error messages are announced without stealing focus.
4. Confirm the QR projector and scanner controls have meaningful names and can be reached without a mouse.
5. Confirm zoom at 200% and mobile widths does not hide actions or create inaccessible horizontal controls.
6. Record any issue with page, control name, expected behavior, actual behavior, and assistive technology version before release.
