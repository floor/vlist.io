// Carousel — MD3-aligned photo carousel using the carousel() plugin
// Demonstrates infinite loop, snap-to-item, variant layouts, and real photos

// The example shell picks native or synthetic. Carousel wrap works in both.
import { carousel, carouselKeylines, createVList, rebuild, registerPreset, full } from "vlist";
import {
  getItems,
  getImageUrl,
  getItemWidth,
  preloadImages,
  watchPhoto,
  watchPhotosIn,
} from "../shared.js";
import {
  photoSrcSet,
  photoPicsumUrl,
  photoCredit,
} from "../../../src/data/photos.js";
import { createStats } from "../../stats.js";
import { createInfoUpdater } from "../../info.js";

registerPreset("full-h", full);

const esc = (s) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );

// =============================================================================
// State
// =============================================================================

let currentVariant = "hero";
const snapControl = document.getElementById("toggle-snap");
const keylinesControl = document.getElementById("toggle-keylines");
const wheelControl = document.getElementById("toggle-wheel");
let currentIndex = 0;
let list = null;
let imagesPreloaded = false;
let items = getItems(currentVariant);
let viewVersion = 0;
let detailWatch = null;

// =============================================================================
// DOM references
// =============================================================================

const listContainerEl = document.getElementById("list-container");
const dotsEl = document.getElementById("carousel-dots");
const detailEl = document.getElementById("photo-detail");
const infoVariantEl = document.getElementById("info-variant");
const infoStepEl = document.getElementById("info-step");

// Arm the load timeout for every slide picture vlist renders, now or later.
watchPhotosIn(listContainerEl);

// =============================================================================
// Template
// =============================================================================

const ITEM_HEIGHT = 480;
const ITEM_WIDTH = 720;

function isVertical() {
  return currentVariant === "full";
}

function isFull() {
  return currentVariant === "full" || currentVariant === "full-h";
}

// A slide's picture comes from the self-hosted set (/photos/<id>-<w>x<h>.webp),
// with its 2x file in srcset. watchPhoto walks the chain when a source is
// missing or hangs: the self-hosted file, then the picsum URL of the same box,
// then the committed placeholder in examples/carousel/images/.
function itemTemplate(item) {
  const isH = !isVertical();
  const isMultiAspect = currentVariant === "multi-aspect";
  const pw = item.w ?? 1;
  const ph = item.h ?? 1;
  let imgW, imgH;
  if (isMultiAspect) {
    const scale = 600 / Math.max(pw, ph);
    imgW = Math.round(pw * scale);
    imgH = Math.round(ph * scale);
  } else {
    imgW = isH ? 800 : 600;
    imgH = isH ? 500 : 800;
  }
  const url = getImageUrl(item.picId, imgW, imgH);
  const srcset = photoSrcSet(item.picId, imgW, imgH);
  const picsum = photoPicsumUrl(item.picId, imgW, imgH);
  const svg = `/examples/carousel/images/${item.picId}.svg`;

  if (imagesPreloaded) {
    return `
      <div class="vlist-carousel-slide photo-slide">
        <img
          class="vlist-carousel-slide__media photo-slide__img photo-slide__img--loaded"
          src="${url}"
          srcset="${srcset}"
          alt="${esc(item.title)}"
          decoding="sync"
          data-photo-fallback="${picsum}"
          data-photo-svg="${svg}"
        />
        <div class="vlist-carousel-slide__overlay photo-slide__overlay">
          <span class="vlist-carousel-slide__title photo-slide__title">${esc(item.title)}</span>
          <span class="vlist-carousel-slide__subtitle photo-slide__location">${esc(item.location)}</span>
        </div>
      </div>
    `;
  }

  return `
    <div class="vlist-carousel-slide photo-slide">
      <img
        class="vlist-carousel-slide__media photo-slide__img"
        src="${url}"
        srcset="${srcset}"
        alt="${esc(item.title)}"
        decoding="async"
        data-photo-fallback="${picsum}"
        data-photo-svg="${svg}"
        data-t="${performance.now()}"
        onload="if(performance.now()-this.dataset.t<100){this.style.transition='none';this.offsetHeight}this.classList.add('photo-slide__img--loaded')"
      />
      <div class="vlist-carousel-slide__overlay photo-slide__overlay">
        <span class="vlist-carousel-slide__title photo-slide__title">${esc(item.title)}</span>
        <span class="vlist-carousel-slide__subtitle photo-slide__location">${esc(item.location)}</span>
      </div>
    </div>
  `;
}

// =============================================================================
// Stats
// =============================================================================

const stats = createStats({
  getScrollPosition: () => list?.getScrollPosition() ?? 0,
  getTotal: () => items.length,
  getItemSize: () => isVertical() ? ITEM_HEIGHT : ITEM_WIDTH,
  getContainerSize: () => {
    const el = document.querySelector("#list-container");
    return isVertical() ? (el?.clientHeight ?? 0) : (el?.clientWidth ?? 0);
  },
});

const updateInfo = createInfoUpdater(stats);

// =============================================================================
// Dots
// =============================================================================

function updateDots() {
  dotsEl.innerHTML = items
    .map(
      (_, i) =>
        `<span class="carousel-dot ${i === currentIndex ? "carousel-dot--active" : ""}" data-index="${i}"></span>`,
    )
    .join("");
}

dotsEl.addEventListener("click", (e) => {
  const dots = dotsEl.querySelectorAll(".carousel-dot");
  if (!dots.length) return;
  const x = e.clientX;
  let closest = 0;
  let minDist = Infinity;
  dots.forEach((dot, i) => {
    const rect = dot.getBoundingClientRect();
    const dist = Math.abs(x - (rect.left + rect.width / 2));
    if (dist < minDist) { minDist = dist; closest = i; }
  });
  currentIndex = closest;
  list?.goTo(closest, { behavior: "smooth" });
  updateDots();
  updateDetail();
  updateStep();
});

// =============================================================================
// Detail panel
// =============================================================================

function updateDetail() {
  const item = items[currentIndex];
  if (!item || !detailEl) return;
  const pw = item.w ?? 300;
  const ph = item.h ?? 300;
  const scale = 300 / Math.max(pw, ph);
  const detailW = Math.round(pw * scale);
  const detailH = Math.round(ph * scale);
  const url = getImageUrl(item.picId, detailW, detailH);
  const srcset = photoSrcSet(item.picId, detailW, detailH);
  const picsum = photoPicsumUrl(item.picId, detailW, detailH);
  const svg = `/examples/carousel/images/${item.picId}.svg`;
  const credit = photoCredit(item.picId);
  detailWatch?.stop();
  detailEl.innerHTML = `
    <div class="photo-detail">
      <div class="photo-detail__frame">
        <img
          class="photo-detail__img"
          src="${url}"
          srcset="${srcset}"
          alt="${esc(item.title)}"
        />
      </div>
      <div class="photo-detail__meta">
        <strong>${esc(item.title)}</strong>
        <span>${esc(item.location)} · #${item.id}</span>
        ${credit ? `<a class="photo-credit" href="${esc(credit.url)}" target="_blank" rel="noopener">Photo by ${esc(credit.author)} on Unsplash</a>` : ""}
      </div>
    </div>
  `;
  // The detail panel is outside the carousel's container: arm it by hand, with
  // the same chain the slides carry.
  const img = detailEl.querySelector(".photo-detail__img");
  detailWatch = img ? watchPhoto(img, [picsum, svg]) : null;
}

function updateStep() {
  if (infoStepEl)
    infoStepEl.textContent = `${currentIndex + 1} / ${items.length}`;
}

// =============================================================================
// Factory + rebuild
// =============================================================================

function factory() {
  const isH = !isVertical();
  const isMultiAspect = currentVariant === "multi-aspect";
  const containerH = listContainerEl.clientHeight || ITEM_HEIGHT;
  const itemWidth = isH
    ? isMultiAspect
      ? (index) => getItemWidth(index, containerH, currentVariant)
      : ITEM_WIDTH
    : undefined;

  return createVList(
    {
      container: "#list-container",
      orientation: isH ? "horizontal" : "vertical",
      ariaLabel: "Photo carousel",
      item: {
        height: isMultiAspect ? containerH : ITEM_HEIGHT,
        width: itemWidth,
        template: itemTemplate,
      },
      items,
    },
    [
      carousel({
        variant: currentVariant,
        snap: snapControl.checked,
        features: keylinesControl.checked ? [carouselKeylines()] : [],
        wheel: wheelControl.checked,
        initialIndex: currentIndex,
        gap: 8,
      }),
    ],
  );
}

function onReady(l) {
  l.on("scroll", updateInfo);
  l.on("range:change", updateInfo);
  l.on("velocity:change", ({ velocity }) => {
    stats.onVelocity(velocity);
    updateInfo();
  });
  l.on("carousel:change", ({ index }) => {
    currentIndex = index;
    updateDots();
    updateDetail();
    updateStep();
  });

  updateInfo();
  updateDots();
  updateDetail();
  updateStep();
  if (infoVariantEl) infoVariantEl.textContent = currentVariant;
}

// The shell's native/synthetic switch calls this so the carousel is built
// again with a fresh plugin, instead of reusing the one on screen.
globalThis.__vlistRecreate = () => createList();

async function createList() {
  items = getItems(currentVariant);
  imagesPreloaded = false;

  const wrap = document.querySelector(".carousel-wrap");
  wrap.classList.toggle("carousel-wrap--vertical", isVertical());

  const version = ++viewVersion;
  const newList = await rebuild(list, factory, {
    key: "carousel",
    transition: { fadeIn: 160, fadeOut: 120, fadeOutDelay: 40 },
  });
  if (version !== viewVersion) {
    newList.destroy();
    return;
  }
  list = newList;
  onReady(list);

  const isH = !isVertical();
  const preloadW = isH ? 800 : 600;
  const preloadH = isH ? 500 : 800;
  preloadImages(currentVariant, preloadW, preloadH).then(() => {
    imagesPreloaded = true;
    listContainerEl
      .querySelectorAll(".photo-slide__img:not(.photo-slide__img--loaded)")
      .forEach((img) => {
        img.style.transition = "none";
        img.classList.add("photo-slide__img--loaded");
      });
  });
}

// =============================================================================
// Prev / Next buttons
// =============================================================================

document.getElementById("btn-prev").addEventListener("click", () => {
  list?.prev(1, { behavior: "smooth" });
});

document.getElementById("btn-next").addEventListener("click", () => {
  list?.next(1, { behavior: "smooth" });
});

// =============================================================================
// Variant buttons
// =============================================================================

document.getElementById("variant-buttons").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-variant]");
  if (!btn) return;
  const variant = btn.dataset.variant;
  if (variant === currentVariant) return;

  currentVariant = variant;
  document.querySelectorAll("#variant-buttons .ui-ctrl-btn").forEach((b) => {
    b.classList.toggle("ui-ctrl-btn--active", b.dataset.variant === variant);
  });

  createList();
});

// =============================================================================
// Carousel options
// =============================================================================

for (const control of [snapControl, keylinesControl, wheelControl]) {
  control.addEventListener("change", createList);
}

// =============================================================================
// Init
// =============================================================================

createList();
