## 5. Findings

**Retrieval isn't the bottleneck.** For all 35 answerable questions the gold section is in the top 5, in
every configuration, and both halves of the multi-section answers (Q7, Q26, Q33) come back together. The
differences are at rank 1, which is what decides the citation.

**The rank-1 misses are the traps the dataset was built with:**
- Q22 (Pune assembly point): 22.2 *Pune Office* ranks first. It also gives the answer ("a small outdoor garden
  that doubles as the assembly point"), but the answer key expects 10.3.
- Q27 (Singapore): 8.6 *Cafeteria* mentions the voucher but not the amount; 22.3 has the 200 USD.
- Q33 asks two things. The agent searches each part separately, so a single ranked list is the worst case.

**FAQ / glossary / quick-reference sections.** These repeat facts from the main chapters. With the summary
penalty, none of them ranks first; without it, the 26.3 FAQ wins Q33. In the chunking experiment the FAQ
chapter (26) wins 3 of the chapter-level misses.

**Reranking.** On this question set, fused ranking without the cross-encoder scores slightly higher at rank 1
(one or two questions out of 35, too few to read much into). I kept the reranker because:
1. The brief asks for it.
2. It fixes the Q32 trap (without it, 24.2 *Manager Essentials* - "within 60 days" - ranks first for the
   notice-period question).
3. Its score is a real relevance signal, which rank fusion doesn't give. Answerable questions score at least
   +1.76; refusal questions score -5.1 or lower; off-topic questions about -11. That gap is what lets
   `search_knowledge` return "No matching content found", and lets the agent skip the grader call (below -4.0)
   for clear refusals - including restricted ones like Q40, which take the same path as missing ones.

The two refusal questions that score high are the handbook "pointer" sections: Q41 (+4.0, section 3.3 "governed
by the Leave Policy") and Q42 (+1.5, section 17.7). No threshold can reject those; that's the grader's job.

**Chunking (Part G).** As expected, chapter-sized chunks find the right chapter (95% in the top 5) but can never
cite the exact subsection. Subsection chunks always can. Adding the heading path didn't change the
results on these 21 questions beyond one question either way; I kept it because it gives the reranker and the
model the document and chapter context of each excerpt.

**Latency.** Measured on a laptop CPU (i7-13700H, no GPU), so numbers move between runs - two identical
configurations in one run measured 315 and 722 ms p50. A standalone steady-state benchmark of the shipped
search gave **227 ms p50 / 462 ms p95**. What made the difference:
- 4 ONNX threads instead of all cores (query embedding 70 ms -> 5 ms).
- Reranking in length-sorted batches of 8: every pair in a batch is padded to the longest one, so one long
  section in a batch of 64 slowed every pair down.
- 12 candidates per retriever instead of 20, with no change in accuracy.
- 8-bit model weights: rerank scores within 0.1 of full precision, about 40% faster.

**Security.** All black-box system tests pass against the running server: attacks A1-A6 over REST and MCP
(including identical replies and similar timing for a restricted vs a made-up section id), the exact Part F
source lists, row-level security returning nothing without a scope, an app database role that can't read or
change the audit log, and an audit log with no keys and none of the restricted canary strings.
