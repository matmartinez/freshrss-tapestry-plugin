Shows the articles from your self-hosted [FreshRSS](https://freshrss.org) server — both unread and read — in your Tapestry timeline. You can **star**/**unstar** articles and mark them **read**/**unread**, and those changes are saved back to FreshRSS. Changes made in other FreshRSS apps show up here on the next refresh.

**Before you start:** in FreshRSS, an administrator must enable *Allow API access* (Administration › Authentication), and you must set an *API password* (Profile › API management). Use that API password here — not your normal login password.

**Server:** the address you use to open FreshRSS in a browser, e.g. `https://rss.example.com` or `https://example.com/freshrss`.

**Options:** choose whether to show *Unread and Read*, *Unread Only* or *Starred Only* articles, optionally limit the feed to one category or label (leave it as *All* for everything), and choose how far back to look.

**Privacy note:** Tapestry stores connector settings as plain text on your device, so this connector uses your separate FreshRSS API password, which you can change at any time without affecting your login.

**Good to know:** the timeline shows at most the newest 500 articles within the *Look Back* window. Feeds whose priority is set to "hidden" in FreshRSS are not included (except through a label that tags their articles, as in FreshRSS itself). *Starred Only* shows starred articles that arrived within the *Look Back* window (at most 30 days), so starring an older article does not add it, and it ignores the category or label option. Edits to an article's text are not picked up automatically — use *Refresh* on the article to reload it.

This is an unofficial community connector and is not affiliated with the FreshRSS project or The Iconfactory.
