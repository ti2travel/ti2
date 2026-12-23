# Coding standards

Use this file when you write or review a change to Ti2 core. It covers only what the linter and the tests cannot check.

## Core and plugin ownership

Core passes generic facts. The plugin owns credential, session and permission decisions.

Test a core change with one question: does it make sense for every plugin? If the rule comes from one external system, it belongs in that system's plugin.

| Core owns | The plugin owns |
| --- | --- |
| Authentication of the Ti2 caller (`auth/`) | Which credentials the external system accepts |
| Routing, the job queue and the response cache | Whether a call needs a user's session, and when to refuse it |
| Facts about the request, such as `backgroundTask` | What a background task can do |
| Delivery of `error.publicDetails` to the caller | The error codes and the text in them |

Example: core sets `backgroundTask: true` when a caller with the admin key marks a request as a background task (`lib/background-task.js`). It does not check for credentials or choose a session. The plugin reads the fact and decides.

When a plugin needs a new fact:

- Name it for what is true about the request, not for what one plugin does with it.
- Set it from verified data, such as the authenticated caller. `payload` belongs to the caller, so it cannot prove a permission.
- Document it in `tutorials/plugin-development.md`, under "Background tasks and error details".

Some core files contain rules for one external system from before this standard. Do not use them as a pattern for new code.
