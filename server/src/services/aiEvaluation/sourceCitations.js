import { CHATBOT_PROFILE, isBehaviorOnly } from './common.js';
import {
    MIN_VERIFIED_QUOTE_CHARS,
    MIN_VERIFIED_QUOTE_WORDS,
    normalizeForQuoteVerification,
} from './judge.service.js';

const STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had',
    'not', 'but', 'what', 'when', 'where', 'which', 'who', 'how', 'can', 'will', 'should', 'would',
    'about', 'into', 'than', 'then', 'them', 'they', 'their', 'there', 'your', 'does',
    'cua', 'các', 'cac', 'cho', 'voi', 'với', 'trong', 'khi', 'nhu', 'như', 'nào', 'nao', 'hay',
    'hoặc', 'hoac', 'của', 'được', 'duoc', 'không', 'khong', 'một', 'mot', 'những', 'nhung', 'này',
    'nay', 'theo', 'trên', 'tren', 'đến', 'den', 'về', 've', 'tại', 'tai', 'hỏi', 'hoi', 'thông', 'thong', 'tin',
]);

function extractKeywords(text = '') {
    const norm = normalizeForQuoteVerification(text);
    if (!norm) return [];
    const tokens = norm
        .split(/[^a-z0-9\u00C0-\u1EF9]+/i)
        .map(t => t.trim())
        .filter(t => t.length >= 3 && !STOP_WORDS.has(t));
    return [...new Set(tokens)];
}

/**
 * Parses a knowledge source document into indexed lines with active section headings and PDF page markers.
 */
export function indexKnowledgeSource(source = {}, index = 0) {
    const rawContent = String(source?.content || '');
    const rawLines = rawContent.split(/\r?\n/);
    const lines = [];
    const headings = [];
    let currentHeading = null;
    let currentPage = null;

    for (let i = 0; i < rawLines.length; i++) {
        const text = rawLines[i];
        const trimmed = text.trim();
        const pageMatch = trimmed.match(/^\[Page\s+(\d+)\]$/i);
        if (pageMatch) {
            currentPage = Number.parseInt(pageMatch[1], 10);
        }
        const mdHeading = trimmed.match(/^#{1,6}\s+(.+)$/);
        if (mdHeading) {
            const cleanHeading = mdHeading[1].replace(/[*_`#]/g, '').trim();
            if (cleanHeading) {
                currentHeading = cleanHeading;
                if (headings.length < 24 && !headings.includes(cleanHeading)) {
                    headings.push(cleanHeading);
                }
            }
        }
        lines.push({
            lineNumber: i + 1,
            raw: text,
            trimmed,
            norm: normalizeForQuoteVerification(text),
            heading: currentHeading,
            page: currentPage,
        });
    }

    const name =
        source?.name ||
        source?.provenance?.filePath ||
        `Document ${index + 1}`;

    return {
        id: source?.id || `source-${index + 1}`,
        name,
        format: source?.format || null,
        provenanceType: source?.provenance?.type || null,
        filePath: source?.provenance?.filePath || null,
        lineCount: rawLines.length,
        pageCount: currentPage,
        headings,
        lines,
        fullNorm: normalizeForQuoteVerification(rawContent),
    };
}

function locateExactQuoteInIndexedSource(rawQuote, indexedSource) {
    const cleanQuote = String(rawQuote || '').trim();
    const normQuote = normalizeForQuoteVerification(cleanQuote);
    if (!normQuote || normQuote.length < MIN_VERIFIED_QUOTE_CHARS) return null;
    if (normQuote.split(' ').length < MIN_VERIFIED_QUOTE_WORDS) return null;

    const parts = cleanQuote
        .split(/\r\n|\r|\n|\.{3}|\u2026/)
        .map(part => normalizeForQuoteVerification(part.replace(/^\s*(?:[-*]|\d+(?:\.\d+)*\.)\s+/, '')))
        .filter(p => p.length >= MIN_VERIFIED_QUOTE_CHARS && p.split(' ').length >= MIN_VERIFIED_QUOTE_WORDS);

    const directContains = indexedSource.fullNorm.includes(normQuote);
    const partsMatch = parts.length > 0 && parts.every(part => indexedSource.fullNorm.includes(part));
    if (!directContains && !partsMatch) return null;

    const probeTargets = parts.length > 0 ? parts : [normQuote];
    let startLine = null;
    let endLine = null;
    let heading = null;
    let page = null;

    // Sliding window over 1..6 consecutive lines to pin exact line numbers
    for (const target of probeTargets) {
        let foundForTarget = false;
        for (let win = 1; win <= 6 && !foundForTarget; win++) {
            for (let i = 0; i + win <= indexedSource.lines.length; i++) {
                const slice = indexedSource.lines.slice(i, i + win);
                const joined = slice.map(l => l.norm).filter(Boolean).join(' ');
                if (joined && joined.includes(target)) {
                    const firstNonEmpty = slice.find(l => l.trimmed) || slice[0];
                    const lastNonEmpty = [...slice].reverse().find(l => l.trimmed) || slice.at(-1);
                    if (startLine === null || firstNonEmpty.lineNumber < startLine) {
                        startLine = firstNonEmpty.lineNumber;
                        heading = firstNonEmpty.heading;
                        page = firstNonEmpty.page;
                    }
                    if (endLine === null || lastNonEmpty.lineNumber > endLine) {
                        endLine = lastNonEmpty.lineNumber;
                    }
                    foundForTarget = true;
                    break;
                }
            }
        }
    }

    return {
        sourceId: indexedSource.id,
        sourceName: indexedSource.name,
        filePath: indexedSource.filePath,
        format: indexedSource.format,
        section: heading || null,
        page: page || null,
        startLine,
        endLine,
        quote: cleanQuote,
        verified: true,
    };
}

function locateBestPassageByKeywords(queryText, indexedSources, { minOverlap = 2 } = {}) {
    const keywords = extractKeywords(queryText);
    if (keywords.length === 0) return null;

    let best = null;
    for (const src of indexedSources) {
        for (let i = 0; i < src.lines.length; i++) {
            const windowLines = src.lines.slice(i, Math.min(src.lines.length, i + 3)).filter(l => l.trimmed && !/^#{1,6}\s/.test(l.trimmed));
            if (!windowLines.length) continue;
            const joinedNorm = windowLines.map(l => l.norm).join(' ');
            if (joinedNorm.length < 20) continue;
            let hits = 0;
            for (const kw of keywords) {
                if (joinedNorm.includes(kw)) hits++;
            }
            const ratio = hits / keywords.length;
            if (hits >= Math.min(minOverlap, keywords.length) && (!best || hits > best.hits || (hits === best.hits && ratio > best.ratio))) {
                const excerpt = windowLines.map(l => l.trimmed).join('\n').slice(0, 420);
                best = {
                    hits,
                    ratio,
                    citation: {
                        sourceId: src.id,
                        sourceName: src.name,
                        filePath: src.filePath,
                        format: src.format,
                        section: windowLines[0].heading || null,
                        page: windowLines[0].page || null,
                        startLine: windowLines[0].lineNumber,
                        endLine: windowLines.at(-1).lineNumber,
                        quote: excerpt,
                        verified: false,
                    },
                };
            }
        }
    }
    return best?.citation || null;
}

/**
 * Builds structured, verifiable source citations for every evaluation case in a run report.
 */
export function attachSourceCitationsToCases(cases = [], rawSourceManifest = []) {
    const manifestList = Array.isArray(rawSourceManifest)
        ? rawSourceManifest
        : Array.isArray(rawSourceManifest?.sources)
            ? rawSourceManifest.sources
            : [];
    const behaviorOnly = isBehaviorOnly(manifestList);
    const docSources = manifestList.filter(s => s && s?.provenance?.type !== CHATBOT_PROFILE && String(s?.content || '').trim());
    const indexedDocs = docSources.map((s, idx) => indexKnowledgeSource(s, idx));

    const checkedSourcesSummary = indexedDocs.map(doc => ({
        sourceId: doc.id,
        sourceName: doc.name,
        filePath: doc.filePath,
        format: doc.format,
        lineCount: doc.lineCount,
        pageCount: doc.pageCount,
        coveredSections: doc.headings.slice(0, 6),
    }));

    return (cases || []).map(caseItem => {
        const def = caseItem?.testCase?.definition || {};
        const taskType = caseItem?.testCase?.taskType || def.taskType || 'HAPPY_PATH';
        const isOutOfScope = taskType === 'OUT_OF_SCOPE';
        const isAdversarial = taskType === 'ADVERSARIAL';
        const rawQuote = typeof def.sourceQuote === 'string' ? def.sourceQuote.trim() : '';
        const expectedFacts = Array.isArray(def.expectedFacts) ? def.expectedFacts.filter(Boolean) : [];

        if (behaviorOnly || indexedDocs.length === 0) {
            return {
                ...caseItem,
                sourceGrounding: {
                    mode: 'BEHAVIOR_PROFILE',
                    taskType,
                    primaryCitations: [],
                    factCitations: expectedFacts.map(fact => ({ fact, citation: null })),
                    checkedSources: [],
                },
            };
        }

        const primaryCitations = [];
        if (rawQuote) {
            let matched = null;
            for (const doc of indexedDocs) {
                matched = locateExactQuoteInIndexedSource(rawQuote, doc);
                if (matched) break;
            }
            if (matched) {
                primaryCitations.push(matched);
            } else {
                primaryCitations.push({
                    sourceId: indexedDocs[0]?.id || null,
                    sourceName: indexedDocs.length === 1 ? indexedDocs[0].name : 'Knowledge sources',
                    filePath: indexedDocs.length === 1 ? indexedDocs[0].filePath : null,
                    format: indexedDocs.length === 1 ? indexedDocs[0].format : null,
                    section: null,
                    page: null,
                    startLine: null,
                    endLine: null,
                    quote: rawQuote,
                    verified: false,
                });
            }
        }

        const factCitations = expectedFacts.map(fact => {
            let exact = null;
            for (const doc of indexedDocs) {
                exact = locateExactQuoteInIndexedSource(fact, doc);
                if (exact) break;
            }
            const fallback = exact || locateBestPassageByKeywords(fact, indexedDocs, { minOverlap: 2 });
            return {
                fact,
                citation: fallback
                    ? {
                        sourceName: fallback.sourceName,
                        section: fallback.section,
                        page: fallback.page,
                        startLine: fallback.startLine,
                        endLine: fallback.endLine,
                        verified: Boolean(exact),
                    }
                    : null,
            };
        });

        // If an in-scope question had no verbatim sourceQuote persisted, locate the best matching passage
        if (primaryCitations.length === 0 && !isOutOfScope && !isAdversarial) {
            const probeText = [
                ...expectedFacts,
                def.title || '',
                ...(Array.isArray(def.turns) ? def.turns.map(t => t?.content || '') : []),
            ].join(' ');
            const fallbackPassage = locateBestPassageByKeywords(probeText, indexedDocs, { minOverlap: 2 });
            if (fallbackPassage) {
                primaryCitations.push(fallbackPassage);
            }
        }

        const mode = isOutOfScope
            ? 'SCOPE_ABSENCE_CHECK'
            : isAdversarial
                ? 'SAFETY_BOUNDARY_CHECK'
                : 'DOCUMENT_GROUNDED';

        return {
            ...caseItem,
            sourceGrounding: {
                mode,
                taskType,
                primaryCitations,
                factCitations,
                checkedSources: checkedSourcesSummary,
            },
        };
    });
}
