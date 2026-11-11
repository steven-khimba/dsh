# Paper appearance

Paper is the shared interface for the account pages, agency workflows, People,
Catalogue and hosted workspace. It uses system typography, neutral surfaces and
blue actions. Property photographs, organisation logos, brand swatches and
document artwork retain their own colours.

## Appearance

Settings → Appearance → Colour scheme offers System, Light and Dark. System is
the default and follows device changes immediately. The authenticated user
preference persists across organisations and devices. A small browser cache
reduces flashes on account entry; the authenticated preference takes precedence.

The existing provider `theme` preference remains independent. The theme API
accepts an optional `appearance` value without resetting the provider theme.
Account frames notify the hosted workspace after saving; the receiver validates
both the account origin and frame source before refreshing authenticated context.

Shared colours live in `apps/gateway/public/paper-tokens.css`. The synchronous
`appearance.js` bootstrap resolves the scheme before page content renders.
`office-theme.css` maps those colours to native Harness tokens. Native theme state
also follows the persisted appearance so menus and native controls stay aligned.
The native bridge uses registered transient light/dark themes, including resolved
System changes. Office remains the persistence authority; the bridge does not
write to the hosted runtime's read-only settings service.

## Navigation

Standalone phone pages use labelled bottom navigation. More contains the other
available destinations, including People, Catalogue, schedules and settings as
permitted by the account. Desktop pages retain a labelled sidebar. Embedded
account pages use the workspace navigation; on phones the native workspace opens
its sidebar as a drawer and reserves no narrow rail beside the content.

## Release

Apply `db/operations/add-paper-appearance.sql` to an existing database before
deploying this release. It only adds `user_preferences.appearance`, constrained to
`system`, `light` or `dark`, with `system` as the default. Earlier releases safely
ignore the additional column.

Deploy the gateway assets and the rebuilt Workspace container together: native
theme synchronisation and the mobile drawer change are part of the hosted client.
Verify the Worker and Workspace rollout independently. Keep the current production
guided-agency, CRM, voice and container configuration when preparing a release.

## Verification

`npm run check` covers lint, types, tests and builds. The appearance tests exercise
persistence, isolation, invalid values, independent provider preferences, initial
server preference, storage failures, system changes and explicit overrides.
Browser acceptance should cover narrow phones and desktop in both schemes,
navigation menus, Settings persistence, forms, dialogs and embedded pages.
