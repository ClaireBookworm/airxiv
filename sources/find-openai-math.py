# finds arXiv papers whose abstract says an OpenAI model found/proved/generated the result.
# writes harvest.json (id -> title, category, matching sentence) for hand review.
# run: python3 sources/find-openai-math.py
import re, sys, time, json, urllib.request, urllib.parse
CATS = "(cat:math.* OR cat:cs.DM OR cat:cs.CG OR cat:cs.DS OR cat:cs.CC OR cat:quant-ph OR cat:math-ph OR cat:cs.IT OR cat:cs.LO)"
Q = f'(abs:OpenAI OR abs:GPT OR abs:ChatGPT OR abs:Codex) AND {CATS}'
MODEL = r"(GPT[-‑ ]?\d[\w.\- ]{0,20}?|ChatGPT[\w.\- ]{0,15}?|OpenAI(?:'s)?(?: internal)?(?: model| system)?|an internal model at OpenAI|Codex|o3|o4-mini)"
VERB = r"(found|discovered|proved|proven|generated|derived|produced|proposed|suggested|obtained|developed|resolved|disproved|constructed|due (?:entirely )?to|written by|solved)"
STRONG = [rf"{VERB}\s+(?:\w+\s+){{0,6}}?(?:by|with|from|using|via)\s+(?:the\s+)?(?:help of\s+)?(?:assistance of\s+)?(?:\w+\s+)?{MODEL}",
          rf"{MODEL}\s+(?:\w+\s+){{0,4}}?{VERB}",
          rf"{MODEL}'s (?:proof|counterexample|construction|resolution|disproof|solution)",
          rf"(?:proof|counterexample|construction|resolution|disproof|solution) (?:\w+ ){{0,3}}(?:by|of|from) {MODEL}"]
out = {}
start = 0
while True:
    url = "https://export.arxiv.org/api/query?" + urllib.parse.urlencode({"search_query": Q, "start": start, "max_results": 200, "sortBy": "submittedDate"})
    for attempt in range(4):
        try: x = urllib.request.urlopen(url, timeout=120).read().decode(); break
        except Exception as e: print("retry", e, file=sys.stderr); time.sleep(10)
    es = re.findall(r"<entry>(.*?)</entry>", x, re.S)
    total = int(re.search(r"totalResults[^>]*>(\d+)", x).group(1))
    for e in es:
        i = re.search(r"<id>.*/abs/(.*?)(v\d+)?</id>", e).group(1)
        t = " ".join(re.search(r"<title>(.*?)</title>", e, re.S).group(1).split())
        s = " ".join(re.search(r"<summary>(.*?)</summary>", e, re.S).group(1).split())
        sents = [z for z in re.split(r"(?<=[.!?])\s+", s) if any(re.search(p, z, re.I) for p in STRONG)]
        if sents: out[i] = {"t": t, "c": re.search(r'primary_category[^>]*term="([^"]+)"', e).group(1), "why": " ".join(sents)[:300]}
    start += len(es)
    print(f"{start}/{total} kept {len(out)}", file=sys.stderr)
    if not es or start >= total: break
    time.sleep(3)
json.dump(out, open("harvest.json", "w"), indent=1)
