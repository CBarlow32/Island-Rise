(() => {
    const container = document.getElementById("impact-map");
    const status = document.getElementById("map-status");
    if (!container || !status) return;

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
    if (typeof L === "undefined") return;

    try {
        const map = L.map(container, { scrollWheelZoom: false, maxZoom: 10 });
        map.fitBounds([[-12.2, 155.4], [-6.3, 166.8]]);
        const tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        }).addTo(map);
        tiles.on("tileerror", () => {
            status.textContent = "Some map images could not be loaded. All locations and details are listed below.";
        });

        // These coordinates are fixed area points provided by the server, never field GPS.
        const areas = [...document.querySelectorAll("[data-impact-area]")]
            .filter(area => area.dataset.lat && area.dataset.lng)
            .map(area => ({ id: area.id, name: area.dataset.name, count: Number(area.dataset.count), element: area,
                lat: Number(area.dataset.lat), lng: Number(area.dataset.lng) }));
        const markers = L.layerGroup().addTo(map);
        const center = group => [
            group.reduce((sum, area) => sum + area.lat, 0) / group.length,
            group.reduce((sum, area) => sum + area.lng, 0) / group.length
        ];
        const width = group => group.length > 1 ? 72 : 40;

        // Merge any pins whose visible bounds would overlap at the current zoom.
        // Recheck after every merge because a group pin has a different size and position.
        function groupedAreas() {
            const groups = areas.map(area => [area]);
            for (let merged = true; merged;) {
                merged = false;
                for (let i = 0; i < groups.length && !merged; i++) {
                    for (let j = i + 1; j < groups.length; j++) {
                        const a = map.project(center(groups[i]), map.getZoom());
                        const b = map.project(center(groups[j]), map.getZoom());
                        if (Math.abs(a.x - b.x) < (width(groups[i]) + width(groups[j])) / 2 + 6 &&
                            Math.abs(a.y - b.y) < 46) {
                            groups[i].push(...groups[j]);
                            groups.splice(j, 1);
                            merged = true;
                            break;
                        }
                    }
                }
            }
            return groups;
        }

        function renderMarkers() {
            const previousFocus = document.activeElement?.dataset?.impactMarkerAreas?.split(",") || [];
            markers.clearLayers();
            let focusReplacement = null;
            groupedAreas().forEach(group => {
                const isGroup = group.length > 1;
                const popup = document.createElement("div");
                popup.className = "impact-popup";
                const heading = document.createElement("strong");
                heading.textContent = isGroup ? "Nearby areas" : group[0].name;
                popup.append(heading);
                group.forEach(area => {
                    const section = document.createElement("section");
                    section.className = "impact-popup-area";
                    if (isGroup) {
                        const areaHeading = document.createElement("h3");
                        areaHeading.textContent = area.name;
                        section.append(areaHeading);
                    }
                    const link = document.createElement("a");
                    link.href = `#${area.id}`;
                    link.textContent = `Go to ${area.name} in the full list`;
                    section.append(link);
                    area.element.querySelectorAll(".impact-card").forEach(card => {
                        const copy = card.cloneNode(true);
                        const image = copy.querySelector("img");
                        if (image) { watchPhoto(image); image.loading = "eager"; }
                        section.append(copy);
                    });
                    popup.append(section);
                });

                const iconWidth = width(group);
                const pinText = isGroup ? `${group.length} areas` : String(group[0].count);
                const icon = L.divIcon({
                    className: "impact-pin-wrapper",
                    html: `<span class="impact-pin${isGroup ? " impact-pin-group" : ""}">${pinText}</span>`,
                    iconSize: [iconWidth, 40], iconAnchor: [iconWidth / 2, 20]
                });
                const label = isGroup
                    ? `Nearby areas: ${group.map(area => area.name).join(", ")}. Select to see projects and businesses.`
                    : `${group[0].name}: ${group[0].count} ${group[0].count === 1 ? "project or business" : "projects and businesses"}`;
                const marker = L.marker(center(group), { icon, title: label, alt: label }).addTo(markers).bindPopup(popup, {
                    maxWidth: 360, maxHeight: Math.max(160, Math.min(300, container.clientHeight - 110))
                });
                marker.on("popupopen", event => {
                    const content = event.popup.getElement().querySelector(".leaflet-popup-content");
                    content.setAttribute("tabindex", "0");
                    content.setAttribute("role", "region");
                    content.setAttribute("aria-label", `${isGroup ? "Nearby areas" : group[0].name} project and business details`);
                });
                const element = marker.getElement();
                element.setAttribute("aria-label", label);
                element.dataset.impactMarkerAreas = group.map(area => area.id).join(",");
                if (previousFocus.some(id => group.some(area => area.id === id))) focusReplacement = element;
            });
            if (focusReplacement) focusReplacement.focus({ preventScroll: true });
        }
        renderMarkers();
        map.on("zoomend", renderMarkers);
        status.textContent = "Pins show areas, not exact project locations. Select a pin to see approved projects and businesses. Nearby areas are grouped until you zoom in.";
    } catch (error) {
        status.textContent = "The map could not be loaded. All locations and details are listed below.";
    }
})();
