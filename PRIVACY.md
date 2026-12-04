# Privacy notes

Chrome Form Filler has no telemetry, cloud synchronization, analytics, or external data transfer.

The extension only observes forms on origins the user explicitly enables. While the vault is unlocked, it may temporarily capture eligible form values to support an explicit save action or a submission-attempt review. Password, payment, one-time-code, hidden, disabled, and read-only controls are excluded by default.

Saved fillings are encrypted before they are written to `chrome.storage.local`. The passphrase is not stored, and there is no recovery mechanism. Temporary submission drafts are encrypted in session storage and expire after 15 minutes. Locking clears the session key and drafts.

Ignored URL patterns are stored in local extension settings. Choosing **Ignore this URL** adds the full address, including any query and fragment.

A backup you export from the saved fillings page contains saved form data, including values and reusable local paths, in an unencrypted JSON file. You control access to this file.

A shared fillings export is unencrypted and contains the included field values from the fillings you select. It omits excluded fields and reusable local file paths. File names and metadata for included file fields may still appear in the export.

For file controls, the extension stores no file bytes. A reusable path is only used if Chrome exposes one for a selected local file; reusing it makes that file’s current contents available to the page immediately when selected.

The extension never intentionally submits forms and does not call `preventDefault()` for submission detection. A page can still navigate or make requests in response to ordinary input and submission events.
