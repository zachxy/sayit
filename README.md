# Say It

Type what you want to say. Get a natural translation, hear it, and practise saying it.
See [SPEC.md](SPEC.md) for the design decisions.

## Run it
```
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp .env.example .env      # then fill in .env
.venv/bin/python app.py   # open http://localhost:5055
```
Try the page with sample data and no keys: `.venv/bin/python app.py --demo`

## Keys
- **Claude:** `ant auth login`   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
- **Azure Speech:** create a Speech resource in the Azure portal, open *Keys and Endpoint*, and copy one key and the region (for example `eastus`).

Keys stay on the server and are never sent to the browser. On your computer, only you can open the app.

## Put it on Vercel
There is no sign-in: anyone with the link can use the app, and your keys pay for it. Do steps 1 and 2 first.

1. **Claude spending stop:** in the Claude Console, set a monthly spend limit and keep automatic top-up off.
2. **Azure spending stop:** use a Speech resource on the free tier (F0). It stops when the free amount is used up instead of charging you. On a paid tier, a budget alert only warns you.
3. Install the Vercel tool: `curl -fsSL https://vercel.com/setup.sh | bash`
4. In this folder, run `vercel login`, then `vercel deploy --prod`. `.vercelignore` keeps `.env` off Vercel.
5. In the Vercel project, open *Settings > Environment Variables*. Add `ANTHROPIC_API_KEY`, `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION`. The `ant` sign-in does not work there.
6. Open *Firewall > Configure > New Rule*. If *Request Path* starts with `/api/`, then *Rate Limit*: fixed window, 60 seconds, 40 requests, key *IP*. Save, then *Review Changes > Publish*. The free plan includes one such rule.
7. Run `vercel deploy --prod` again, so the app picks up the keys.

Do not drag this folder into the browser to deploy it: it contains `.env`.

## Limits
To protect your spending, the app allows 30 Claude requests a minute (200 a day) and 18 Azure requests a minute (1000 a day). Everyone using the app shares these. Change them in `.env`: see `.env.example`. Daily totals are kept in `usage.json`.

On Vercel, one person (one internet address) can also use only part of that: 12 Claude and 14 Azure requests a minute, 60 and 250 a day. Change this in `PER_PERSON` in `limits.py`. People on the same Wi-Fi share an address. These counts are kept in memory: they start again when Vercel restarts the app, and each running copy counts separately. So they are approximate, and steps 1 and 2 above are the real protection.

## Where your data goes
Typed text goes to Claude (Anthropic), also while someone pauses typing, before they press Translate. They can turn that off in Settings. The translation and your recording go to Azure. The server does not save recordings or phrases. It keeps sounds it recently made in memory for a while. Phrases, stars, sounds and choices are kept in the browser. On Vercel, the app keeps a scrambled form of each address in memory for up to a day, to count usage.

## Files
- `app.py`: server, Claude prompts, Azure calls, language list
- `scoring.py`: cuts the recording into pieces and scores each one
- `public/`: the page
- `demo.py`: sample data for demo mode

To add a language, add one line to `LANGUAGES` in `app.py`. Check that Azure supports it for pronunciation assessment and has a voice for it.
