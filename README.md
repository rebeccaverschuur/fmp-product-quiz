# Fairmont quiz

Open [the presenter screen](https://quiz.fmp.ad/host) with your Fairmont login before people join. Players connect to `Fairmont_N`, open [quiz.fmp.ad](https://quiz.fmp.ad/) and enter a name. The [table QR](public/img/qr-code.png) goes straight to that player page. The presenter screen shows the same code.

There is one live room. **Reset Game clears the room**, including names and scores. Use it before players join to load an edit made after opening the lobby. Starting the quiz locks in those questions for that game. Space ends a question early. At the end, Play Again keeps connected players and New Game clears them. Restarting the service loses the room.

## Change the quiz

1. Pull `main` from [Bec/product-quiz on Gitea](https://archive.fmp.ad/Bec/product-quiz) with `git pull --ff-only origin main`. Keep unrelated work intact.
2. Edit `questions.json`. Set the title, default `timePerQuestion` in seconds (3 to 300) and a list of questions. Each needs `question`, two to four `options` and the index of the right answer in `correct` (A = 0 through D = 3, within the options given). An optional `time` overrides the default for one question. The Excel importer `python3 load-questions.py FILE.xlsx` with openpyxl replaces the file. Check the title, question count and answer order after import.
3. Run `node -e "require('./lib/questions').validateQuiz(require('./questions.json'))"`. Check the diff and commit only the intended file. Push to Gitea with `git push origin HEAD:main`. **Keep edits off GitHub.** The old GitHub copy publishes answers on the internet. Render is a separate fallback with its own questions.
4. Run `scripts/verify-live` from this checkout. It compares the serving code and the questions for the next game with your checkout, without joining or resetting a room. Check the short code it prints against the presenter lobby before play. A warning there means the server used a saved copy. Retry after checking Gitea and the file.

## Local development

Run `npm ci`, `npm test` and `QUIZ_DEV_HOST=1 npm start` on a trusted development machine. The local host mode has no login. Open `http://localhost:3000/host` and `http://localhost:3000/`. The QR always points at the live site.

## Deploy code

On apps, as the checkout owner, run `cd /opt/product-quiz && git pull --ff-only && scripts/deploy` between games. Run `scripts/verify-live` from a current checkout. To roll back code, revert the code commit in Gitea and redeploy. Revert a bad question edit in Gitea and open a fresh game. Keep the running room intact until the presenter is ready.

- The app reads only `main:questions.json` via Git archive when a new game loads. The image carries a fallback. The read-only deploy key for that one repository and pinned SSH host keys live in `~/.config/product-quiz/{questions,known_hosts}` on apps. The separate apps checkout uses the standard read-only host deploy key.
- Install `deploy/quiz.nginx` as the quiz site and test nginx before reloading. It needs the shared `$connection_upgrade` map and the quiz certificate. Keep the app and oauth2-proxy on loopback. Only the authenticated presenter socket gets the trusted presenter header. The open player socket must always strip it.
- Keycloak client `quiz` uses the exact callback in Compose, confidential code flow with PKCE S256, basic and email scopes. Keep `OAUTH2_PROXY_CLIENT_SECRET` and `OAUTH2_PROXY_COOKIE_SECRET` in `~/.config/product-quiz/oauth.env` on apps, mode 0600. After changing `deploy/presenters.txt`, recreate the login container to remount the file.
