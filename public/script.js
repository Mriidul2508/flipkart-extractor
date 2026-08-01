document.addEventListener('DOMContentLoaded', () => {
    const productUrlInput = document.getElementById('productUrl');
    const reviewerNameInput = document.getElementById('reviewerName');
    const convertBtn = document.getElementById('convertBtn');
    const searchBtn = document.getElementById('searchBtn');

    const resultArea = document.getElementById('resultArea');
    const resultTitle = document.getElementById('resultTitle');
    const reviewUrlInput = document.getElementById('reviewUrl');
    const copyBtn = document.getElementById('copyBtn');
    const openBtn = document.getElementById('openBtn');

    const errorArea = document.getElementById('errorArea');
    const loading = document.getElementById('loading');
    const loadingText = document.getElementById('loadingText');
    const stopBtn = document.getElementById('stopBtn');

    // Set by an in-flight search so the Stop button can cancel it; null when idle.
    let onStop = null;

    if (window.location.protocol === 'file:') {
        showError('Warning: Open via http://localhost:3000, not directly as a file.');
    }

    // --- Get General Review Link ---
    convertBtn.addEventListener('click', async () => {
        const inputUrl = productUrlInput.value.trim();
        if (!validateInput(inputUrl)) return;

        hideError(); hideResult();
        showLoading('Expanding link...');

        try {
            const response = await fetch('/expand-url', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: inputUrl })
            });
            const data = await response.json();
            if (data.expandedUrl) {
                const reviewUrl = generateReviewUrl(data.expandedUrl);
                if (reviewUrl) showResult('Review Page Link:', reviewUrl);
            } else {
                showError('Failed to process the link.');
            }
        } catch {
            showError('Server connection failed. Make sure the server is running on http://localhost:3000');
        } finally {
            hideLoading();
        }
    });

    // --- Find Specific Reviewer ---
    searchBtn.addEventListener('click', async () => {
        const inputUrl = productUrlInput.value.trim();
        const reviewerName = reviewerNameInput.value.trim();

        if (!validateInput(inputUrl)) return;
        if (!reviewerName) { showError('Please enter the Reviewer Name to search.'); return; }

        hideError(); hideResult();

        const BATCH_SIZE       = 3;
        const BASE_DELAY       = 800;  // ms — avoids Flipkart rate-limiting
        const MAX_DELAY        = 8000; // ms — ceiling for adaptive backoff
        const MAX_PAGES        = 500;  // runaway guard only, NOT a search budget
        const MAX_BLOCKED_RUNS = 3;    // consecutive all-error batches before giving up

        // There is no page budget: the search runs until the reviewer is found or the
        // reviews genuinely run out. `stopReason` records *why* it ended so a blocked
        // or cancelled run is never reported as "this person didn't review it".
        let stopReason   = null;
        let fatalMessage = null;
        let cancelled    = false;
        let page         = 1;
        let pagesSearched = 0;
        let blockedRuns  = 0;
        let delayMs      = BASE_DELAY;

        onStop = () => { cancelled = true; };

        try {
            while (!stopReason && page <= MAX_PAGES) {
                const endPage = page + BATCH_SIZE - 1;
                showLoading(`Searching pages ${page}–${endPage}... (${pagesSearched} scanned so far)`);

                if (page > 1) await delay(delayMs);

                if (cancelled) { stopReason = 'cancelled'; break; }

                const promises = [];
                for (let i = page; i <= endPage; i++) {
                    promises.push(
                        fetch('/find-reviewer', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ url: inputUrl, name: reviewerName, page: i })
                        })
                        .then(r => r.json())
                        .catch(e => ({ error: e.message, currentPage: i }))
                    );
                }

                const results = await Promise.all(promises);
                results.sort((a, b) => (a.currentPage || 0) - (b.currentPage || 0));

                const ok = results.filter(d => !d.error);
                pagesSearched += ok.length;

                for (const data of results) {
                    if (data.error) {
                        console.warn(`Page ${data.currentPage} error:`, data.error, data.statusCode || '');
                        // A fatal rejection (bad/unresolvable link) will fail identically
                        // on every page — stop now and surface the real reason rather
                        // than grinding through batches and calling it "blocked".
                        if (data.fatal) { fatalMessage = data.error; stopReason = 'fatal'; break; }
                        continue;
                    }

                    // Exact match — got the specific review permalink
                    if (data.found && data.reviewUrl) {
                        const name = data.reviewerName || reviewerName;
                        showResult(
                            `Found review by "${name}" — page ${data.currentPage}:`,
                            data.reviewUrl
                        );
                        stopReason = 'found';
                        break;
                    }

                    // Name found in page but reviewId not extractable — show page URL as fallback
                    if (data.nameFoundOnPage && data.reviewUrl) {
                        showResult(
                            `Found "${reviewerName}" on page ${data.currentPage} (review permalink not available — link opens that page):`,
                            data.reviewUrl
                        );
                        stopReason = 'found';
                        break;
                    }
                }
                if (stopReason) break;

                // Every page in the batch errored — back off and count it as a blocked run.
                if (ok.length === 0) {
                    blockedRuns++;
                    delayMs = Math.min(delayMs * 2, MAX_DELAY);
                    console.warn(`Batch ${page}–${endPage} fully failed (${blockedRuns}/${MAX_BLOCKED_RUNS}), delay now ${delayMs}ms`);
                    if (blockedRuns >= MAX_BLOCKED_RUNS) { stopReason = 'blocked'; break; }
                } else {
                    blockedRuns = 0;
                    delayMs = BASE_DELAY;

                    // Only trust end-of-reviews when the WHOLE batch came back clean and
                    // empty. A partial batch is inconclusive — one transient failure must
                    // not end the search.
                    if (ok.length === BATCH_SIZE && ok.every(d => d.endOfReviews)) {
                        stopReason = 'end';
                        break;
                    }
                }

                if (cancelled) { stopReason = 'cancelled'; break; }
                page += BATCH_SIZE;
            }

            if (!stopReason) stopReason = 'guard';
        } catch {
            stopReason = 'connection';
        } finally {
            onStop = null;
            hideLoading();

            if (stopReason === 'fatal') {
                showError(fatalMessage);
            } else if (stopReason === 'end') {
                showError(`Searched all ${pagesSearched} pages of reviews — no review by "${reviewerName}". They may not have reviewed this product.`);
            } else if (stopReason === 'blocked') {
                showError(`Flipkart is blocking requests — try again in a few minutes. "${reviewerName}" may still have a review (searched ${pagesSearched} pages).`);
            } else if (stopReason === 'cancelled') {
                showError(`Stopped after ${pagesSearched} pages.`);
            } else if (stopReason === 'guard') {
                showError(`Stopped at the ${MAX_PAGES}-page safety limit after ${pagesSearched} pages. "${reviewerName}" was not found in that range.`);
            } else if (stopReason === 'connection') {
                showError('Search failed due to a connection error. Please try again.');
            }
        }
    });

    stopBtn.addEventListener('click', () => { if (onStop) onStop(); });

    copyBtn.addEventListener('click', () => {
        reviewUrlInput.select();
        document.execCommand('copy');
        const orig = copyBtn.innerText;
        copyBtn.innerText = 'Copied!';
        setTimeout(() => { copyBtn.innerText = orig; }, 2000);
    });

    function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

    function validateInput(url) {
        if (!url) { showError('Please enter a Flipkart product link.'); return false; }
        return true;
    }

    function generateReviewUrl(url) {
        if (!url.includes('flipkart.com')) { showError('Not a valid Flipkart link.'); return null; }
        try {
            const urlObj = new URL(url);
            if (urlObj.pathname.includes('/p/')) {
                urlObj.pathname = urlObj.pathname.replace('/p/', '/product-reviews/');
            } else if (!urlObj.pathname.includes('/product-reviews/')) {
                showError('Could not identify this as a Flipkart product page. Use a link with /p/ in it.');
                return null;
            }
            urlObj.searchParams.delete('reviewId');
            urlObj.searchParams.delete('page');
            return urlObj.toString();
        } catch {
            if (url.includes('/p/')) return url.replace('/p/', '/product-reviews/');
            if (url.includes('/product-reviews/')) return url;
            showError('Could not identify this as a Flipkart product page.');
            return null;
        }
    }

    function showResult(title, url) {
        resultTitle.innerText = title;
        reviewUrlInput.value = url;
        openBtn.href = url;
        resultArea.classList.remove('hidden');
    }

    function hideResult()  { resultArea.classList.add('hidden'); }
    function showError(msg) { errorArea.innerText = msg; errorArea.classList.remove('hidden'); }
    function hideError()   { errorArea.classList.add('hidden'); }

    function showLoading(text) {
        loadingText.innerText = text;
        loading.classList.remove('hidden');
        convertBtn.disabled = true;
        searchBtn.disabled = true;
        // Only a cancellable search sets onStop — never disable it, it's the way out.
        stopBtn.classList.toggle('hidden', !onStop);
    }

    function hideLoading() {
        loading.classList.add('hidden');
        stopBtn.classList.add('hidden');
        convertBtn.disabled = false;
        searchBtn.disabled = false;
    }
});
