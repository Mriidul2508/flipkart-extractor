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

        const MAX_PAGES   = 40;
        const BATCH_SIZE  = 3;
        const BATCH_DELAY = 800; // ms — avoids Flipkart rate-limiting

        let found = false;

        try {
            for (let page = 1; page <= MAX_PAGES && !found; page += BATCH_SIZE) {
                const endPage = Math.min(page + BATCH_SIZE - 1, MAX_PAGES);
                showLoading(`Searching pages ${page}–${endPage} of ${MAX_PAGES}...`);

                if (page > 1) await delay(BATCH_DELAY);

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

                let endOfReviewsConfirmed = false;

                for (const data of results) {
                    if (data.error) {
                        console.warn(`Page ${data.currentPage} error:`, data.error);
                        continue;
                    }

                    // Exact match — got the specific review permalink
                    if (data.found && data.reviewUrl) {
                        const name = data.reviewerName || reviewerName;
                        showResult(
                            `Found review by "${name}" — page ${data.currentPage}:`,
                            data.reviewUrl
                        );
                        found = true;
                        break;
                    }

                    // Name found in page but reviewId not extractable — show page URL as fallback
                    if (data.nameFoundOnPage && data.reviewUrl) {
                        showResult(
                            `Found "${reviewerName}" on page ${data.currentPage} (review permalink not available — link opens that page):`,
                            data.reviewUrl
                        );
                        found = true;
                        break;
                    }

                    if (data.endOfReviews) endOfReviewsConfirmed = true;
                }

                if (!found && endOfReviewsConfirmed) {
                    showError(`Reached the end of reviews without finding "${reviewerName}". They may not have reviewed this product.`);
                    break;
                }
            }
        } catch {
            showError('Search failed due to a connection error. Please try again.');
        } finally {
            hideLoading();
            if (!found && errorArea.classList.contains('hidden')) {
                showError(`Could not find a review by "${reviewerName}" in the first ${MAX_PAGES} pages.`);
            }
        }
    });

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
    }

    function hideLoading() {
        loading.classList.add('hidden');
        convertBtn.disabled = false;
        searchBtn.disabled = false;
    }
});
