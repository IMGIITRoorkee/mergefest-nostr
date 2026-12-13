<!-- Title: say what this PR does, e.g. "Show relative times on posts". It becomes the commit message, so leave out issue numbers and prefixes like "feat:". -->

Closes #

## Summary

<!-- Show the change, don't only describe it. Pick the smallest view that makes it clear:
     - a diff of a file tree, call tree or component tree, with + and - lines
     - pseudocode for new logic
     - a Mermaid diagram for data flow
     Here that could be a Mermaid sequence diagram of the messages between the web app and the relay, or a diff of the component tree.
     Then a line or two on how you did it, why this way, and anything you tried that didn't work. -->

## Evidence

<!-- Proof that it works, as a before and after. Web app: screenshots, with a before and after if you changed existing UI, and a screen recording if anything moves or updates live. Server: the Nostr messages or API calls you sent and what came back. -->

- **Before:**
  **After:**

Tested on:

- Browser and OS (or phone):
- Python / Node version:

## Merge Danger

**Door:** <!-- "two-way" if reverting the PR undoes it cleanly. "one-way" if it's hard to undo, e.g. it changes the database or event format, so existing data needs migrating. -->

**Blast Radius:** <!-- One or two words for what could break if this is wrong, e.g. "none", "web app", "relay", "every client". -->

## Checklist

- [ ] This PR closes exactly one issue, and I'm assigned to it
- [ ] `pytest`, `ruff check .` and `ruff format --check .` pass (if I changed `server/`)
- [ ] `npm test`, `npm run lint`, `npm run typecheck`, `npm run format:check` and `npm run build` pass (if I changed `web/`)
- [ ] Added or updated tests if behaviour changed
- [ ] I've read [CONTRIBUTING.md](https://github.com/IMGIITRoorkee/mergefest-nostr/blob/main/CONTRIBUTING.md) and filled in every section above
- [ ] No real names, enrolment numbers or secret keys anywhere in this PR

## AI tools used

<!-- Which tools, and for what. "None" is fine. -->
