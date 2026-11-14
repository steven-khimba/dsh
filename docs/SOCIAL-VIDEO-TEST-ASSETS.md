# Social-video test music

Use the generator below when local or staging qualification needs selectable music before licensed production tracks are available:

```bash
node scripts/generate-social-video-test-music.mjs
```

It creates three 65-second synthetic MP3 files, a validated catalogue and a deployment-settings fragment under `.data/social-video-test-music/`. Every display name, object key and licence reference says that the asset is test-only. The generated deployment fragment retains an empty `estateSocialVideoOrganisations` list, so generating the files does not enable the feature.

Upload each MP3 to the `FILES` bucket using the exact `storageKey` in `music-catalogue.test-only.json`. Copy `estateSocialVideoMusic` from `deployment-fragment.test-only.json` into the non-production deployment settings. Add only the intended local or staging organisation ID to `estateSocialVideoOrganisations` when exercising the workflow.

These tones are functional renderer fixtures. They are not licensed music, are not suitable for customer exports, advertising or public social posts, and do not satisfy the production music or human media-review release gates. Keep the production organisation allowlist empty until approved tracks replace this catalogue.
