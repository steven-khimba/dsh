# Property overview refinement

Software: an existing estate-agency workspace, with property facts and brochure controls.

Retain the app's typography, blue accent, theme tokens and real CRM content. Use open sections and equal edges rather than enclosing cards. Keep the existing ghost actions for opening, downloading and regenerating brochures, and explicit property editing. No new libraries, persistence or invented content.

Changes: remove Open source listing, remove the Property PDF subtitle, reduce Brochure to a compact toolbar, remove the redundant At a glance eyebrow, align Edit with Property facts on phones, and harmonise facts and photo heading sizes. Internal reference remains secondary.

Verification: frontend typechecking and scoped ESLint passed. The authorised catalogue workflow passed in Chromium, WebKit and iPhone emulation, checking 1440, 1024, 768, 390 and 320px for overflow and edit alignment. The final WebKit rerun passed after the last typography change. Desktop and phone screenshots were inspected; fixture data had no photos. Existing brochure actions and the property editor remain exercised. This pass did not verify live CRM mutations or deploy.

Taste script result: `GATE: OFF (no build active)`. Its landing-page gate did not verify this authenticated React workspace. The repository's browser fixtures supplied the rendered checks above. No gate pass is claimed, and dark-theme screenshots were not rerun in this small refinement.

Delivery: local changes only.
