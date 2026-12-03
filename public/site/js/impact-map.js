// Impact map explorer: a numbered list of places beside a Leaflet map.
// Selecting a place in the list or its pin opens a detail panel with that
// place's projects and businesses. Pillar buttons filter the list, the pins,
// the detail panel and the full list further down the page.
//
// Privacy: pins use fixed province points from the server (data-lat/lng on
// each area), never the GPS points field staff record.
// Works in layers: without JavaScript the list links jump to the full list;
// if the map library or tiles don't load, the list, details and filters
// still work, so nothing depends on the map (slow or no connection).
(() => {
    const container = document.getElementById("impact-map");
    const status = document.getElementById("map-status");
    const placesBox = document.querySelector("[data-impact-places]");
    const detail = document.querySelector("[data-impact-detail]");
    const filterBox = document.querySelector("[data-impact-filters]");
    if (!container || !status || !placesBox || !detail) return;

    // Replace a photo that fails to load with a short "Photo not available" note.
    function watchPhoto(image) {
        const showFallback = () => {
            const message = document.createElement("p");
            message.className = "impact-photo-unavailable";
            message.textContent = "Photo not available.";
            image.replaceWith(message);
        };
        image.addEventListener("error", showFallback, { once: true });
        if (image.complete && image.currentSrc && !image.naturalWidth) showFallback();
    }
    document.querySelectorAll("[data-impact-area] .impact-card img").forEach(watchPhoto);

    // Every area, read from the full list (the server's data, so the map and list always match).
    const areas = [...document.querySelectorAll("[data-impact-area]")].map(element => ({
        id: element.id,
        number: element.dataset.number,
        name: element.dataset.name,
        element,
        listItem: placesBox.querySelector(`[data-place="${element.id}"]`),
        lat: element.dataset.lat ? Number(element.dataset.lat) : null,
        lng: element.dataset.lng ? Number(element.dataset.lng) : null
    }));
    const byId = new Map(areas.map(area => [area.id, area]));
    let pillar = "";        // "" = all pillars
    let openId = null;      // area shown in the detail panel
    let map = null;         // stays null if Leaflet didn't load
    let markers = null;     // pin layer, once the map exists
    const SOLOMONS = [[-12.2, 155.4], [-6.3, 166.8]];
    const fitAll = () => { if (map) map.fitBounds(SOLOMONS); };

    // Cards in an area that match the current pillar filter.
    const visibleCards = area => [...area.element.querySelectorAll(".impact-card")]
        .filter(card => !pillar || card.dataset.pillar === pillar);
    const countText = n => `${n} ${n === 1 ? "project or business" : "projects and businesses"}`;

    // ---- Detail panel ---------------------------------------------------
    function openArea(id, { focus = true } = {}) {
        const area = byId.get(id);
        if (!area) return;
        openId = id;
        detail.replaceChildren();

        const back = document.createElement("button");
        back.type = "button";
        back.className = "impact-back";
        back.innerHTML = '<span aria-hidden="true">←</span> All places';
        back.addEventListener("click", closeArea);

        const heading = document.createElement("h3");
        heading.tabIndex = -1;
        heading.innerHTML = `<span class="impact-num" aria-hidden="true"></span> `;
        heading.querySelector(".impact-num").textContent = area.number;
        heading.append(area.name);

        const cards = visibleCards(area);
        const count = document.createElement("p");
        count.className = "small muted";
        count.textContent = countText(cards.length);
        detail.append(back, heading, count);
        cards.forEach(card => {
            const copy = card.cloneNode(true);
            copy.hidden = false;
            const image = copy.querySelector("img");
            if (image) { watchPhoto(image); image.loading = "eager"; }
            detail.append(copy);
        });

        placesBox.hidden = true;
        detail.hidden = false;
        detail.scrollTop = 0;
        highlightPin();
        if (map && area.lat != null) map.flyTo([area.lat, area.lng], Math.max(map.getZoom(), 8), { duration: 0.6 });
        if (focus) {
            heading.focus({ preventScroll: true });
            // On a phone the panel sits below the map, so bring it into view.
            if (window.matchMedia("(max-width: 860px)").matches) detail.scrollIntoView({ behavior: "smooth", block: "start" });
        }
    }

    function closeArea() {
        const previous = openId;
        openId = null;
        detail.hidden = true;
        detail.replaceChildren();
        placesBox.hidden = false;
        highlightPin();
        if (map) fitAll();
        // Return keyboard focus to the place the person just looked at.
        const link = previous && placesBox.querySelector(`[data-area-link="${previous}"]`);
        if (link) link.focus();
    }

    // List links open the panel instead of jumping down the page.
    placesBox.addEventListener("click", event => {
        const link = event.target.closest("[data-area-link]");
        if (!link) return;
        event.preventDefault();
        openArea(link.dataset.areaLink);
    });
    // Escape closes the panel.
    detail.addEventListener("keydown", event => { if (event.key === "Escape") closeArea(); });

    // ---- Pillar filter --------------------------------------------------
    function applyFilter() {
        let shown = 0;
        areas.forEach(area => {
            area.element.querySelectorAll(".impact-card").forEach(card => { card.hidden = Boolean(pillar) && card.dataset.pillar !== pillar; });
            const n = visibleCards(area).length;
            area.element.hidden = n === 0;
            if (area.listItem) {
                area.listItem.hidden = n === 0;
                area.listItem.querySelector("[data-place-count]").textContent = countText(n);
            }
            if (n) shown += 1;
        });
        placesBox.querySelector("[data-impact-empty]").hidden = shown > 0;
        if (openId) {
            if (visibleCards(byId.get(openId)).length) openArea(openId, { focus: false });
            else closeArea();
        }
        if (map) renderMarkers();
    }
    if (filterBox) {
        filterBox.hidden = false;
        filterBox.addEventListener("click", event => {
            const button = event.target.closest("[data-pillar]");
            if (!button) return;
            pillar = button.dataset.pillar;
            filterBox.querySelectorAll("[data-pillar]").forEach(b => b.setAttribute("aria-pressed", String(b === button)));
            applyFilter();
        });
    }

    // ---- Map --------------------------------------------------------------
    // Stop here if Leaflet didn't load (no connection to unpkg): list, details and filters still work.
    if (typeof L === "undefined") return;

    // A group pin sits at the average point of its areas.
    const center = group => [
        group.reduce((sum, area) => sum + area.lat, 0) / group.length,
        group.reduce((sum, area) => sum + area.lng, 0) / group.length
    ];
    const pinText = group => group.map(area => area.number).join(" · ");
    const width = group => Math.max(40, 22 + pinText(group).length * 9);

    // Merge pins whose visible bounds would overlap at the current zoom.
    function groupedAreas() {
        const groups = areas.filter(area => area.lat != null && !area.element.hidden).map(area => [area]);
        for (let merged = true; merged;) {
            merged = false;
            for (let i = 0; i < groups.length && !merged; i++) {
                for (let j = i + 1; j < groups.length; j++) {
                    const a = map.project(center(groups[i]), map.getZoom());
                    const b = map.project(center(groups[j]), map.getZoom());
                    if (Math.abs(a.x - b.x) < (width(groups[i]) + width(groups[j])) / 2 + 6 && Math.abs(a.y - b.y) < 46) {
                        groups[i].push(...groups[j]);
                        groups.splice(j, 1);
                        merged = true;
                        break;
                    }
                }
            }
        }
        return groups.map(group => group.sort((x, y) => x.number - y.number));
    }

    // Mark the open place's pin so it stands out.
    function highlightPin() {
        if (!markers) return;
        markers.eachLayer(marker => {
            const element = marker.getElement();
            if (element) element.querySelector(".impact-pin").classList.toggle("is-active", marker.areaIds.includes(openId));
        });
    }

    // Draws numbered pins. One place: opens its details. Several places close
    // together: zooms in so they separate.
    function renderMarkers() {
        markers.clearLayers();
        groupedAreas().forEach(group => {
            const isGroup = group.length > 1;
            const w = width(group);
            const icon = L.divIcon({
                className: "impact-pin-wrapper",
                html: `<span class="impact-pin${isGroup ? " impact-pin-group" : ""}">${pinText(group)}</span>`,
                iconSize: [w, 40], iconAnchor: [w / 2, 20]
            });
            // A text label for screen readers, since the pin itself is just a number.
            const label = isGroup
                ? `Places ${group.map(a => `${a.number}, ${a.name}`).join("; ")}. Select to zoom in.`
                : `${group[0].number}. ${group[0].name}: ${countText(visibleCards(group[0]).length)}. Select to see details.`;
            const marker = L.marker(center(group), { icon, title: label, alt: label, keyboard: true }).addTo(markers);
            marker.areaIds = group.map(area => area.id);
            marker.on("click", () => {
                if (isGroup) map.flyToBounds(L.latLngBounds(group.map(a => [a.lat, a.lng])).pad(0.6), { maxZoom: 10, duration: 0.6 });
                else openArea(group[0].id);
            });
            marker.getElement().setAttribute("aria-label", label);
        });
        highlightPin();
    }

    try {
        // Scroll-wheel zoom is off so scrolling the page doesn't get stuck on the map.
        map = L.map(container, { scrollWheelZoom: false, maxZoom: 10 });
        fitAll();
        const tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        }).addTo(map);
        tiles.on("tileerror", () => {
            status.textContent = "Some map images could not be loaded. Use the list of places instead.";
        });
        markers = L.layerGroup().addTo(map);
        renderMarkers();
        map.on("zoomend", renderMarkers);
        status.textContent = "Pins show provinces, not exact project locations. Numbers match the list of places.";
    } catch (error) {
        map = null;
        status.textContent = "The map could not be loaded. Use the list of places instead.";
    }
})();
