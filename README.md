# PintPath — Pub Crawl Planner

An interactive pub crawl planner built with the **Google Maps JavaScript API**, **Google Places API (New)**, and **Google Routes API**.

## Features
- **Live Bar Discovery**: Automatically scans and highlights nearby bars & pubs as you pan or zoom the map (multi-point distance-ranked sweeps so neighborhood streets aren't hidden by the 20-result cap).
- **Venue & Street Search**: Search any bar, pub, hybrid venue, street, or city to pin venues or jump straight to a neighborhood.
- **Interactive Right-Side Crawl Drawer**: Opens automatically when you select your first bar, numbering each stop on both the map and itinerary.
- **Drag-and-Drop Reordering & Auto-Renumbering**: Drag bars to organize your route, or remove a stop (e.g. removing `#1` promotes `#2` to `#1`) with instant Undo.
- **Walking Pathfinder (`1 → 2 → 3…`)**: Auto-optimizes stop order from `#1` (or respects your custom dragged order) and draws color-coded walking legs with clear `1 → 2`, `2 → 3` visual direction pills on the map and per-leg walking times in the drawer.
- **Per-Bar Rules**: Add custom pub crawl rules or quick-pick presets to any stop; rules travel with bars when reordered and export when sharing.
- **Busy Times**: Shows estimated hourly busyness charts (12 PM – 1 AM) anchored to real Google opening hours and venue popularity, with day-of-week switching and one-click links to live Google Maps Popular Times.
- **Share & Open in Google Maps**: Export your exact walking crawl directly to Google Maps or copy a shareable URL + text itinerary.

## Running Locally
No build step or Node.js required — serve the directory with any static HTTP server:

```bash
python3 -m http.server 8123 --bind 127.0.0.1
```

Then open http://localhost:8123/.

## Google Maps API Setup
Enable these three APIs on your Google Cloud project (with billing enabled):
1. **Maps JavaScript API**
2. **Places API (New)**
3. **Routes API**

Provide your API key in any of three ways:
- Enter it in the in-app **Connect Google Maps API** modal (stored locally in your browser's `localStorage`).
- Paste it into `js/config.js` locally (do not commit your live API key to a public repo).
- Pass `?key=YOUR_API_KEY` in the URL.
