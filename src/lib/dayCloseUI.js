"use strict";
// Tiny browser-only helper holding emailOutcomeNote(), the plain-language "Finish for
// the day" result text. Created 14 Aug 2026 to stop that text drifting between the counter
// screen's button and the desk sidebar's; since Phase 3 retired the counter screen (20 Aug
// 2026), public/app.js is its only consumer. Kept as-is rather than folded back into app.js —
// it is display copy for one feature and the separation still reads clearly. Deliberately NOT
// folded into shared.js: that file is the server+browser business-math port (inr/words/totals/
// parseCSV/...), required by server.js too — this is pure browser display copy for one feature,
// never needed server-side, and mixing it in would blur what shared.js is for. No build step,
// same as shared.js: a plain global, loaded via <script src="/lib/dayCloseUI.js"> by index.html
// (after shared.js, before the page's own script) and served the same way — this file lives in
// src/lib/, mounted at /lib by server.js's static route, same as shared.js.
(function (root) {
  "use strict";

  // email_skipped_reason (14 Aug 2026 — see src/dayClose.js) means the day
  // was closed with NO email, on purpose: either nothing at all happened
  // today ('no_activity'), or the 8pm summary already covered everything
  // and nothing new happened after it ('no_new_activity'). Both are a
  // complete, successful "finish for the day" — just one that correctly
  // sent nothing.
  function emailOutcomeNote(dayClose) {
    if (!dayClose) return "Summary email did not go out.";
    if (dayClose.email_skipped_reason === "no_activity") return "Nothing happened today — no email needed.";
    if (dayClose.email_skipped_reason === "no_new_activity") return "Nothing new since the 8:00 PM summary — no extra email needed.";
    if (dayClose.email_ok) return "Summary emailed.";
    return "Summary email did not go out.";
  }

  root.DeskDayClose = { emailOutcomeNote };
})(typeof self !== "undefined" ? self : this);
