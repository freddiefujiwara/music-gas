# music-gas

A Google Apps Script project for the Songs of Kawaguchi (「川口の歌」). It serves the podcast RSS feed, rebuilds the song article, and provides the API for music-admin.

The original MP3 files live in `API/music` in Google Drive. The Internet Archive serves the audio for playback. This endpoint does not serve audio. It used to return Drive audio as base64 JSON through `?track=`. That route was removed when playback moved to the podcast feed.

## API

- `GET ?o=rss` returns the podcast RSS feed (XML) from `music-db`.
- `POST { action, ... }` calls the music-admin API. See below.
- Errors return `{ ok: false, error }`.

## Set up the music folder

You do not need a separate mapping table. The script scans the `music` folder inside `API` in Drive. It looks for MP3 files with names like `<スラッグ>.mp3`: a slug made of lowercase letters, numbers, and hyphens. The script uses this list to get RSS enclosure sizes and to check whether files exist during publishing and uploading.

To add a song, put its MP3 in the folder and add a row to `music-db`, usually through music-admin. The script skips other files, such as lyrics files or draft takes with `[未公開 …]` in the name.

## Rebuild the song article

The `music-db` spreadsheet is the source of truth. Run `generateArticle()` from the Apps Script editor to rebuild the document body. It reads the songs marked TRUE in the `tracks` tab in `sort` order, and the `tags`, `suno_profile`, `intro`, and `outro` fields from the `meta` tab.

Set these Script Properties:

- `MUSIC_DB_ID`: The ID of the `music-db` spreadsheet.
- `ARTICLE_DOC_ID`: The ID of the output document. The script changes **only this document**. In staging, always use the ID of a copy that can be replaced.

The script needs permission to read the spreadsheet and write to the document. After merging the change that adds these permissions, run `generateArticle()` once from the editor and grant access again. If there are no published songs, the function stops with an error instead of clearing the article.

## Admin API for music-admin

Send a `POST` with JSON as `text/plain`. This API uses the same sign-in setup as the other admin sites. It checks the Google ID token against `AVAILABLE_GMAILS` and gives the owner a session that lasts 30 days. The owner can also make a temporary link that grants the same access. The script stores session hashes in the `owner_sessions` and `share_sessions` tabs of `music-db`. It creates missing tabs the first time they are needed.

Actions:

- `exchange_session`, `revoke_session`, `issue_share`, `revoke_share`
- `list_tracks`: All rows, including unpublished songs, plus the article settings.
- `create_track`, `update_track`, `delete_track`: Deleting a song removes only its spreadsheet row.
- `update_meta`
- `upload_mp3`: Saves an MP3 of up to 10 MB in the music folder in Drive.
- `publish_track`, `unpublish_track`, `regenerate_article`, `check_archive`

Number the data rows from 1, without counting the header. You can also send the current `file` value to check that the row matches. `update_track` cannot change `file`.

`publish_track` does these steps in order: set the spreadsheet's publish flag to TRUE, upload the MP3 to the Internet Archive, then rebuild the article. You can safely repeat each step. The API reports each result and does not undo completed steps. Uploads use the ias3 API with `Authorization: LOW <access>:<secret>`. Keep both keys in Script Properties only. If the keys are missing, the API reports `skipped_not_configured` for that step and still publishes the song.

Other Script Properties:

- `AVAILABLE_GMAILS`: Comma-separated list of allowed Google accounts.
- `GOOGLE_OAUTH_CLIENT_ID`: OAuth client ID shared with the other apps.
- `GOOGLE_JWKS_JSON` (optional): Cached Google signing keys (JWKS). ID tokens are verified locally (RS256) against these keys, then an embedded key snapshot, so sign-in spends no UrlFetch and keeps working while the UrlFetch quota is exhausted. Only an unknown `kid` (key rotation) fetches the current JWKS once and caches it here; if that fetch fails, verification fails closed.
- `IA_ACCESS_KEY` and `IA_SECRET_KEY`: Internet Archive S3 keys. Only the owner should set them. Publishing still runs without these keys.
- `URLFETCH_STATS_TOKEN` (optional): Dedicated token for `action=urlfetch_stats` (UrlFetch consumption counts) only, sent as `token` on GET or POST. It unlocks nothing else; while unset, the token entry rejects every request and the counts stay owner-only.
- `MUSIC_FOLDER_NAME` (optional): The music folder name. The default is `music`. Use `music-staging` in staging to keep it separate from production.

The occasional JWKS refresh (unknown `kid` only) and Internet Archive uploads need the `script.external_request` scope. After merging the change that adds this scope, run a function once from the editor in both projects and grant access again.

## Podcast RSS

`GET ?o=rss` returns only songs marked TRUE in the `tracks` tab of `music-db`, newest first. The script builds the audio URL for each episode from the file name: `https://archive.org/download/freddiefujiwara-<スラッグ>/<ファイル名>`. It skips songs whose files are missing from the Drive folder. If `MUSIC_DB_ID` is missing or the script cannot read the spreadsheet, it returns a channel with no items so subscriptions still work.

## Deploy

The CI setup is the same as in the other `-gas` repositories.

- Pushes to `main` deploy to production.
- Pushes to other branches deploy to staging.
- Required GitHub secrets: `CLASPRC_JSON`, `DEPLOYMENT_ID`, `STAGING_SCRIPT_ID`, and `STAGING_DEPLOYMENT_ID`.
- The `scriptId` in `.clasp.json` is the production project ID. CI replaces it for staging.

Before the first use, run a function once from the Apps Script editor and grant permission to read Drive.
