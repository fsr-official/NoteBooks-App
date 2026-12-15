"use strict";

// Phase M versioning UI for the NoteBooks desktop application.
// Runs in its own renderer window and talks to the main process through
// `window.notebooksDesktop` (the preload bridge). No build step required.

const versionsBody = document.getElementById("versions-list");
const versionsEmpty = document.getElementById("versions-empty");
const currentNote = document.getElementById("current-note");
const tagsList = document.getElementById("tags-list");
const tagsEmpty = document.getElementById("tags-empty");
const detailSection = document.getElementById("detail-section");
const detailTitle = document.getElementById("detail-title");
const detailVersionEl = document.getElementById("detail-version");
const detailVersionDD = document.getElementById("detail-version-dd");
const detailTagDD = document.getElementById("detail-tag-dd");
const detailCommitDD = document.getElementById("detail-commit-dd");
const detailDateDD = document.getElementById("detail-date-dd");
const detailDownloadDD = document.getElementById("detail-download-dd");
const detailNotesEl = document.getElementById("detail-notes");
const restoreBtn = document.getElementById("restore-btn");
const detailStatus = document.getElementById("detail-status");
const detailProgress = document.getElementById("detail-progress");

let selectedVersion = null;
let unsubscribeProgress = null;

async function load() {
  try {
    const [versions, tags] = await Promise.all([
      window.notebooksDesktop.listVersions(),
      window.notebooksDesktop.listGitTags(),
    ]);
    renderVersions(versions);
    renderTags(tags);
  } catch (error) {
    versionsBody.innerHTML = `<tr><td colspan="5">Failed to load version history: ${error}</td></tr>`;
  }
}

function renderVersions(versions) {
  versionsBody.innerHTML = "";
  if (!versions.length) {
    versionsEmpty.hidden = false;
    return;
  }
  const current = versions.find((version) => version.isCurrent);
  currentNote.textContent = current
    ? `Current version: ${current.version}`
    : "Current version: unknown";

  for (const version of versions) {
    const row = document.createElement("tr");

    const tdVersion = document.createElement("td");
    tdVersion.textContent = version.version;

    const tdTag = document.createElement("td");
    tdTag.textContent = version.tag ?? "—";

    const tdDate = document.createElement("td");
    tdDate.textContent = version.date ?? "—";

    const tdCurrent = document.createElement("td");
    tdCurrent.className = "num";
    tdCurrent.textContent = version.isCurrent ? "yes" : "";

    const tdAction = document.createElement("td");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "detail";
    button.textContent = "Details";
    button.dataset.version = version.version;
    tdAction.appendChild(button);

    row.append(tdVersion, tdTag, tdDate, tdCurrent, tdAction);
    versionsBody.appendChild(row);
  }

  versionsBody.addEventListener("click", (event) => {
    const button = event.target.closest("button.detail");
    if (button) showDetails(button.dataset.version);
  });
}

async function showDetails(version) {
  selectedVersion = version;
  detailSection.hidden = false;
  detailSection.scrollIntoView({ behavior: "smooth", block: "nearest" });

  detailTitle.textContent = `Version ${version}`;
  detailVersionEl.textContent = version;
  detailVersionDD.textContent = version;
  detailTagDD.textContent = "—";
  detailCommitDD.textContent = "—";
  detailDateDD.textContent = "—";
  detailDownloadDD.textContent = "—";
  detailNotesEl.textContent = "";
  restoreBtn.hidden = true;
  restoreBtn.disabled = false;
  detailStatus.textContent = "";
  detailProgress.hidden = true;

  try {
    const v = await window.notebooksDesktop.getVersion(version);
    if (!v) {
      detailStatus.textContent = "Version details unavailable.";
      return;
    }
    detailTagDD.textContent = v.tag ?? "—";
    detailCommitDD.textContent = v.commit ?? "—";
    detailDateDD.textContent = v.date ?? "—";
    detailDownloadDD.textContent = v.downloadUrl ?? "—";
    detailNotesEl.textContent = v.notes ?? "—";

    if (!v.isCurrent && v.downloadUrl) {
      restoreBtn.hidden = false;
    }
  } catch (error) {
    detailStatus.textContent = `Failed to load details: ${error}`;
  }
}

restoreBtn.addEventListener("click", async () => {
  if (!selectedVersion) return;
  restoreBtn.disabled = true;

  unsubscribeProgress?.();
  unsubscribeProgress = window.notebooksDesktop.onDownloadProgress((progress) => {
    detailProgress.hidden = false;
    detailProgress.value = progress.bytesReceived ?? 0;
    if (progress.totalBytes) detailProgress.max = progress.totalBytes;
    detailStatus.textContent = `Downloading ${progress.bytesReceived} of ${
      progress.totalBytes ?? "?"
    } bytes…`;
  });

  try {
    detailStatus.textContent = "Restoring version…";
    await window.notebooksDesktop.restoreVersion(selectedVersion);
    detailStatus.textContent = "Installed. The app is restarting…";
  } catch (error) {
    detailStatus.textContent = `Restore failed: ${error}`;
    restoreBtn.disabled = false;
  } finally {
    unsubscribeProgress?.();
    unsubscribeProgress = null;
  }
});

function renderTags(tags) {
  tagsList.innerHTML = "";
  if (!tags.length) {
    tagsEmpty.hidden = false;
    return;
  }
  for (const tag of tags) {
    const item = document.createElement("li");
    item.textContent = `${tag.tag} — ${tag.commit} (${tag.date || "unknown date"})`;
    tagsList.appendChild(item);
  }
}

load();
