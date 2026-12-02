SIGNAL LAB  -  strategy signals on live Hyperliquid prices
Research and testing only. Not financial advice.

WHAT IT DOES
  - Watches 20 liquid pairs every time a candle closes (live Hyperliquid perp prices;
    Bybit, OKX and Binance are backups).
  - Runs Wyckoff on 1-hour candles with a 1R target. Only setups that pass every
    must-have rule (grade B or better) are sent. Chosen from 7,680 tested variants.
    7 months, 20 pairs: 81 trades, 63% wins, +17.3R. About 1 signal every 2 days.
    Removed after testing: SMC, Price Action, ICT Silver Bullet, Trend Pullback, 15m candles.
    (Volume Profile was removed: worst results in backtests.)
  - Sends a signal with: LONG/SHORT, strategy, time, order type (limit or market/CMP),
    entry, stop loss, take profit and position size.
  - Follows every signal by itself: expired (limit never filled), PROFIT (TP hit),
    LOSS (SL hit) or closed at the time limit.
  - Win rate per strategy and per coin, full history, CSV download, backtests, and a
    plain-English guide. Optional Telegram alerts.

------------------------------------------------------------
OPTION A - RUN IT ONLINE ON RENDER (works without your PC)
------------------------------------------------------------
1. Put this folder on GitHub
   - github.com -> New repository -> name it signal-lab -> Create
   - "uploading an existing file" -> drag in everything inside this folder
     (server.js, package.json, render.yaml, README.txt, .gitignore, and the public folder)
   - Commit
2. Deploy
   - render.com -> New -> Blueprint -> pick the signal-lab repo -> Apply
   - It uses render.yaml: Frankfurt server (the backup exchanges block US servers), Starter plan with a
     small disk so history is kept. About $7/month + disk.
   - Free option: in render.yaml set plan to free and delete the disk lines. It works,
     but history resets when Render restarts it, and it sleeps after 15 minutes with no
     visitors. A free uptime pinger (e.g. UptimeRobot) hitting /health every 5 minutes
     keeps it awake.
3. Open the link Render gives you (https://signal-lab-xxxx.onrender.com).

TELEGRAM ALERTS (optional)
  - In Telegram, message @BotFather -> /newbot -> copy the token it gives you.
  - Send any message to your new bot, then open
    https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates and copy "chat":{"id": ...}
  - In Render -> your service -> Environment, add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.
  - Keep the token private. Never paste it in chats or on GitHub.

------------------------------------------------------------
OPTION B - RUN IT ON YOUR PC
------------------------------------------------------------
  Needs Node.js 18+ (nodejs.org). Double-click "Start Signal Lab.bat".
  Your browser opens http://localhost:8791. Keep the black window open.
  Test without internet:  node server.js --demo   (fake prices, clearly labelled)

SETTINGS (environment variables, all optional)
  SYMBOLS            coins to watch, comma separated (e.g. BTCUSDT,ETHUSDT). Default: 20 liquid
                     Hyperliquid perps: BTC ETH SOL XRP ZEC XMR NEAR LIT TRUMP kPEPE ENA AAVE ZRO
                     DOGE UNI SUI BNB ADA LINK VVV
  TARGET_R           take-profit size in R, default 2
  MAX_BARS           candles before a trade is closed at market, default 96
  LIMIT_EXPIRY_BARS  candles a limit order waits to fill, default 16
  SCAN_SECONDS       how often to check, default 60
  DATA_DIR           where history is saved, default ./data

HOW RESULTS ARE COUNTED (so they stay honest)
  - Only closed candles are used. No peeking at the future.
  - Fees of 0.06% per side are included.
  - If one candle touches both stop and target, it counts as a loss.
  - Signals are only recorded from the moment the bot is running. No back-filled wins.
