# Charts in the chat

## Visualizations Without a Dashboard

Hapsu intentionally ships no standalone dashboard. Instead, `hapsu-mcp` serves one self-contained viewer over the same authenticated MCP connection. When your agent calls one of these four tools, an MCP Apps-capable client shows the result as an interactive view in the conversation:

| Tool | What you see | What you can do in the view |
|---|---|---|
| `metric_timeseries` | Active users, event volume, or RevenueCat revenue over time, optionally broken down by platform, country, OS, app version, or event name | Change the time range or interval, focus one series, stack event or revenue breakdowns |
| `funnel` | Ordered 2- or 3-step conversion funnel with the drop-off between steps | Change the time range, which reruns the funnel |
| `get_user_timeline` | One person's events, newest first, including linked anonymous activity | Change the time range, search and filter, expand an event to inspect its properties and context, load older events |
| `render_chart` | A chart of your own SQL query: `line`, `bar`, `stacked_bar`, `area`, `heatmap`, `table`, or `kpi` | For plotted charts, hover for exact values and switch to a data table. To change the query, ask your agent |

- **Verified clients:** all four views were tested live in **Claude Desktop**, **`claude.ai`**, and the **Codex app** (the ChatGPT desktop app in Codex mode). In the Codex app, all four views rendered inline on Hapsu 0.1.0 (`render_chart` bar and line, `metric_timeseries`, `funnel`, and `get_user_timeline`). The line chart showed the **Data** and **SQL** buttons. Interactions inside the views, including range changes, filters, and loading older events, were untested. Other MCP Apps clients have not been tested. See [how to connect them](./getting-started.md#see-charts-funnels-and-timelines-in-the-chat).
- **Numbers you can check:** every view built from a Basin query has an **SQL** button that shows the exact query it ran.
- **Everywhere else:** MCP clients without MCP Apps support, and `hapsu tool call` in a terminal, get the tool results as structured JSON text. In **Codex CLI**, the tools run and return text and JSON only, with no views.

See [example prompts](./getting-started.md#see-charts-funnels-and-timelines-in-the-chat) for each view.
