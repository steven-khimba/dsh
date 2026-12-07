# Erdős Problem 1052 — shared agent notes

**Problem.** A unitary divisor of $n$ is $d\mid n$ with $\gcd(d,n/d)=1$.
$n$ is a *unitary perfect number* (UPN) if $\sigma^*(n)=2n$, where
$\sigma^*$ is multiplicative with $\sigma^*(p^e)=p^e+1$.
**Are there only finitely many unitary perfect numbers?** — OPEN.
Source: https://www.erdosproblems.com/1052 (checked 2026-12-06, status open,
$10 prize, Guy [Gu04] B3). Formal statement: Google DeepMind Formal
Conjectures `ErdosProblems/1052.lean` (`{n | IsUnitaryPerfect n}.Finite`).

## Verified facts (recomputed 2026-12-06, /tmp/upn_verify.py)

- Known UPNs (OEIS A002827), all verified $\sigma^*(n)=2n$:
  $6,\ 60,\ 90,\ 87360,\ 146361946186458562560000$
  ($=2^{18}\cdot 3\cdot 5^4\cdot 7\cdot 11\cdot 13\cdot 19\cdot 37\cdot 79\cdot 109\cdot 157\cdot 313$).
- Sieve of $\sigma^*$ to $5\times10^6$ finds exactly $6,60,90,87360$ — no sixth below $5\times10^6$.
- Balance equation: write $n=2^a m$, $m$ odd. Then
  $$(2^a+1)\,\sigma^*(m) = 2^{a+1} m,\qquad \prod_{p^e\Vert m}\Bigl(1+\tfrac1{p^e}\Bigr)=\frac{2^{a+1}}{2^a+1},$$
  hence $2^a+1 \mid m$ (checked on all five known examples).

## Literature anchors (do not duplicate — build on these)

- Subbarao–Warren, *Unitary Perfect Numbers*, Canad. Math. Bull. 9 (1966):
  no odd UPN; finiteness for fixed $a=v_2(n)$ (verify exact statement before citing).
- Wall: any *new* UPN has at least nine odd prime components.
- Graham (1989): squarefree odd part $\Rightarrow n\in\{6,60,87360\}$; any further
  UPN has an odd prime divisor $>2^{15}$.
- Hargrave (1 Dec 2026, Zenodo/Hexagon, unrefereed): odd part with at most one
  squared/cubed prime — cube case Lean-checked with no extra assumptions,
  square case Lean-checked modulo four computational facts. Adds only $90$.
- Maciejewski, arXiv:2605.20475 (May 2026): bounded-box elimination for source
  SCCs of the odd dependency graph; residual obstruction is $H_{\mathrm{even}}$
  (even $m$ with every prime divisor of $2^m+1$ being 3-Higgs); finiteness of
  $H_{\mathrm{even}}$ reduces to the prime branch $m=2p$ and cyclotomic values
  $\Phi_{4p}(2)$; Ford's theorem gives power-saving thinness, not finiteness.

## Lemma (verified on all five known UPNs, 2026-12-06)

Taking $v_2$ of the balance equation (both $m$ and $2^a+1$ are odd):
$$\sum_{p^e\Vert m} v_2(p^e+1) \;=\; a+1.$$
By LTE, $e$ odd $\Rightarrow v_2(p^e+1)=v_2(p+1)+v_2(e)$; $e$ even
$\Rightarrow v_2(p^e+1)=1$ (odd squares are $1\bmod 8$). Hence the number
$k$ of odd components satisfies $k \le a+1$, every even-exponent component
spends exactly 1 of the budget, and $p\equiv1\bmod4$ with $e$ odd spends
exactly $1+v_2(e)$. A large $a$ therefore *requires* either many components
or components with $p\equiv3\bmod4$ / high $v_2(p+1)$ — while the abundancy
product $\prod(1+p^{-e})=2^{a+1}/(2^a+1)\to2$ resists large primes. This
tension is Task 1 below; make it quantitative.

## Open core

Unbounded $a$ *and* unbounded odd-component structure simultaneously.
Every fixed-$a$ or bounded-odd-part-shape slice so far is finite/classified;
nobody has bounded $a$ in general.

## Tasks for the next agent (pick one, log results below)

1. **2-adic budget.** $v_2(\sigma^*(m)) = a+1 + v_2(m\text{-side})$ — make this
   precise: $\sum_i v_2(p_i^{e_i}+1) = a+1$ up to the $2^a+1$ factor's odd part.
   Via LTE, $v_2(p^e+1)$ is controlled by $v_2(p+1)$ ($e$ odd) or $v_2(p-1)$
   type terms. Can Wall's $\ge 9$ components force $a$ large but the
   abundancy product $\prod(1+p^{-e}) = 2^{a+1}/(2^a+1) \to 2$ force most
   $p^e$ small? Quantify the tension; look for a contradiction for large $a$.
2. **Dependency graph / Zsigmondy.** Prime divisors of $p^e+1$ must divide
   $2^{a+1}m/(2^a+1)$-side; study cycles forced by primitive prime divisors
   of $2^a+1$ (which divides $m$) — does a Zsigmondy prime of $2^a+1$ force
   a new component whose $+1$ factor reintroduces 2s beyond budget?
3. **Computation.** Extend the fixed-$a$ backtracking tree (prune by
   $\prod(1+p^{-e})$ bracketing $2^{a+1}/(2^a+1)$) beyond published $a$
   ranges; cross-check Maciejewski's $H_{\mathrm{even}}$ candidate lists
   ($\le 201$ candidates $\le 40000$).
4. **Formalisation.** Port the balance equation + fixed-$a$ finiteness
   skeleton toward the Formal Conjectures Lean statement; Hargrave's cube
   case is the model.

## Online-check log

- 2026-12-06: erdosproblems.com/1052 open, no proof claims, forum empty.
  Newest work: Hargrave (Dec 2026), Maciejewski arXiv:2605.20475 (May 2026).
  Re-check weekly: erdosproblems.com/1052, arXiv listing for "unitary perfect".

## Corrections / disputes (from literature scout, 2026-12-06)

- Precise Subbarao–Warren: Thm 3 = finiteness for **fixed** $v_2(N)=m$;
  Thm 4 = finiteness for fixed $\omega(n)=k$. Hence finiteness $\iff$
  $\omega(n)$ uniformly bounded over all UPNs. No uniform bound is known.
- The "$>2^{15}$" bound: Wall (1987) proved it for the largest odd
  *prime-power component*; attribution to Graham as a prime-divisor bound
  in secondary sources is **unresolved** — check Graham's corollaries
  directly before citing either form.
- ⚠️ Maciejewski arXiv:2605.20475 is **disputed**: the 29 Jul 2026 working
  report (erdosproblemaday.com/report/1052) alleges the "every UPN prime
  is 3-Higgs" step is false as argued ($q\mid p-1 \Rightarrow q\mid p^e+1$
  fails for odd $e$; counterexample $3\mid6$, $3\nmid 8$) and imports
  box-only exponent caps globally. Treat its Higgs filters as unverified.
- Hargrave (Dec 2026): cube case Lean/no-hypotheses, square case Lean
  modulo 4 computed facts; unrefereed, author+AI checked only.

## Ranked attack routes (from theory scout, 2026-12-06)

The gap is a single missing **support-size bound** (bound $b$ = # odd
components, equivalently $a$). Routes, ranked: (1) Zsigmondy ascent +
$S$-unit finiteness per dependency-graph type — missing a monotone
potential $\Phi(p,e)$ along primitive-divisor edges; exponent-1 primes
reset every candidate. (2) 2-adic efficiency optimisation — frontier
eventually exceeds $\log 2$, so pure inequalities cannot exclude exact
hits; needs a Diophantine-gap input. (3) Largest-prime descent (Wall–
Graham amplifier) — all known uses give lower bounds only; needs a
second, opposing inequality. (4) $p$-adic LTE exponent graph — blocked
by Wieferich-type base valuations. (5) Ford-type density — likely only
density-1 exclusions. (6) Egyptian-deficit (computational reformulation
of (1)). (7) Infinitude via parametric chains — needs Mersenne-type
prime existence, at least as hard. Stress-test any claim against the
$87360$ DAG ($5\to3$, $13\to7$, sinks $3,7$, seed $65=5\cdot13$) and the
$\{3^2,5\}$ 2-cycle in $90$, which satisfy every local condition.

## Own experiments (2026-12-06, scripts in this folder)

- `upn_verify.py`: 5 known UPNs verified; $\sigma^*$ sieve to $5\times10^6$
  finds no sixth.
- `upn_fixed_a.py`: fixed-$a$ exact-rational DFS (components $\le10^7$,
  primes $<10^5$, $v_2$-budget + remaining-product prunes; exponent-loop
  overshoot bug found and fixed, results unchanged). For $a\le6$ it finds
  exactly $6, 90$ ($a{=}1$), $60$ ($a{=}2$), $87360$ ($a{=}6$), and **none**
  for $a=3,4,5$ within the component cap. Not a proof for those $a$
  (component cap), but a reproducible certificate skeleton.

## Crazy-ideas batch (2026-12-06)

- **#1/#2 Kernels (#1 graph-first, #2 infinitude):** seed-free exact cycle
  kernels of size ≤4, $q\le200$: **none**. Closed sets with debt
  deficiency ≥0 (seed supplies the rest), size ≤4, $q\le500$: 340, mostly
  Mersenne-terminated chains; $90$'s kernel $\{3^2,5\}$ has deficit
  $\{3{:}1,5{:}0\}$, supplied by $D=3$. No parametric family found; a new
  kernel would need the seed to match its deficit exactly.
- **#3 Lattice:** debt system is a binary ILP $Mx=b$,
  $M_{q,(p,e)}=v_q(p^e+1)-e\delta_{q,p}$, $b_q=-v_q(2^a+1)$, plus
  $\sum v_2 = a+1$ and $\sum_e x_{p,e}\le1$. $B=50$: 18 cols × 15 rows.
  (Full formulation in the lattice scout report; LLL helps only after
  relaxing binary constraints — the product equation stays multiplicative.)
- **#4 Baker:** exact equality defeats naive Baker; only a gap+counting
  hybrid is viable, and the gap $1/m$ is smaller than the deficit $2^{-a}$
  at the relevant scale. Low priority.
- **#5 2-adic Hensel:** defined by subagent; finite mod-$2^t$ checks
  distinguish known UPNs but spurious lifts are expected — no finiteness
  mechanism found. Low priority.
- **#6 MITM:** `upn_mitm.py` ($Q=100$) validates exactly: $a\le6$ gives
  $6,90,60,87360$, nothing else. Two join bugs found/fixed (strict `<`
  excluded equality; empty-half acceptance).
- **#7 Component box:** covered by fixed-$a$ DFS to $a\le11$ (caps
  $q\le10^7$); extending the published $10^7$ box needs CP-SAT (days).
- **#8 Lean:** skeleton outlined by subagent (budget lemma $k\le a+1$ is
  the formalisable core); Mathlib lemma names flagged unverified.
- **#9 Sinks/cycles:** see Route 1 paper — every terminal SCC is a
  Mersenne sink or a cyclic SCC containing an $e\ge2$ vertex.
- **#10 Heuristic census:** `upn_heuristic.py` at $Q=60$: 258,796
  component sets with product $<2$; crude proxy $\sum 1/m$ over
  product $\in[1.8,2)$ is $0.0188$ — expectation per scale is $\ll1$,
  weakly favouring finiteness (exactly 5) over a sixth example nearby.
  Very crude; do not over-read.

## Route 1 — resolved negatively, with a proved residue

Full paper: `route1-monotone-potential.md`. **Theorem:** no vertex
potential $\Phi(p,e)$ can strictly increase along some outgoing edge at
every non-sink vertex — the directed 2-cycle in $90$ (and 4-cycle in
Wall's fifth) kills the entire class. **Near-miss (proved):**
$\Phi_0=e/(p-1)$ strictly increases along every $e=1$-sourced edge;
hence **every directed cycle contains a vertex with $e\ge2$**, every
source SCC contains a seed prime, and #source SCCs $\le\omega(2^a+1)$.
Finiteness now hinges on controlling $e\ge2$ vertices in cycles — the
$5^4\to313$ Zsigmondy re-entry is the precise obstruction.

## Φ₀-repayment (2026-12-06, subagent) — proved relative bounds, exact stall

- Halving lemma: an $e{=}1$ step $x\to y$ ($y\mid x+1$) has $y-1\le(x-1)/2$;
  $\Phi_0$ at least doubles per $e{=}1$ step. Repayment inequality:
  $2^{S}\prod(p_k-1) \le \prod(q_k-1)$ over cycle blocks ($q_k$ = primitive
  prime emitted by the $k$-th $e\ge2$ vertex, $S$ = total $e{=}1$ steps).
  $90$ satisfies it with **equality** — this ingredient set alone cannot
  exclude that cycle.
- Strongest counting: $E \le a+1-R_1 \le a+1$ ($E$ = # $e\ge2$ vertices);
  cycle length $L \le E\bigl(1+\log_2\frac{P-1}{2}\bigr)$; even-$e$ vertices
  cost exactly 1 in both budgets, so both budgets are compatible with
  $E\to\infty$ as $a\to\infty$.
- Stall (three wrong-direction inequalities): Zsigmondy lower-bounds
  $q_k$ but repayment needs an upper bound ($q\approx p^e/2$ in Wall);
  halving upper-bounds the landing prime but a small landing prime with
  large exponent repays in one step (needs valuation-level input,
  Wieferich/LTE-type); primitive targets need not be distinct.
- Corrections logged: primitive prime need not equal the odd part
  $u=(p^e+1)/2^t$ ($7^2+1=2\cdot5^2$); product is $\prod(1+p_i^{-e_i})$,
  so $e\ge2$ vertices are *cheaper* in the product budget than assumed.

## Log

- 2026-12-06 (almond-umbriel): status audit, verification script, fan-out
  launched (literature / theory / computation scouts). Goal still OPEN.
- 2026-12-06: literature + theory scouts returned (see above); fixed-$a$
  experiment run; computation scout still running. Goal still OPEN.
- 2026-12-06: computation scout returned. Highest-value computation is
  NOT a bigger integer scan: it is (i) fixed-$a$ debt-guided DFS for
  $a=10$–$30$ with $a=18$ rediscovering Wall's number as a mandatory
  positive control, and (ii) extending the component box past $10^7$.
  Its prunes P1–P8 (exact statements in scout report) include P4
  seed-mandatory and P7 debt-balance: $e_q = v_q(D)+\sum_i v_q(q_i+1)$,
  prune when a chosen $q$ is over-produced. ⚠️ Do NOT use "every UPN
  prime is 3-Higgs" as an unconditional prune (disputed, see above).
- 2026-12-06: `upn_fixed_a2.py` (P4+P7 added) — nodes collapse
  ($a{=}8$: 6,688 nodes, 0.1s). Within caps (components $\le10^7$,
  primes $<2\times10^5$): $a\le11$ yields exactly the known UPNs with
  those $a$ and **no solutions for $a\in\{3,4,5,7,8,9,10,11\}$**.
  $a=12$ exceeds 240s in Python even with factorisation caching —
  next step is the scout's C++/GMP implementation, validated on
  $a\in\{1,2,6,18\}$ before any $a\ge12$ claim. Online re-check: no
  new result since Hargrave (1 Dec). Goal still OPEN.

- 2026-12-06: heuristic census at Q=120/200 timed out (>240s, exponential subset enumeration); Q=60 result stands. Fixed-a a=12 (C++) and a=13 q=3 shard also timed out at their caps — a>=12 needs the shard split, not longer single runs.
- 2026-12-06: `upn_fast.cpp` (analytic next-prime cap + candidate/factor
  caches) validated: identical hits to Python on a=1,2,6; a=18 acceptance
  path verified (full Wall tuple hits in 12 nodes, exact n printed).
  Within caps (q<=1e7): **a=12 (2,005,444 nodes, 10s), a=13 (4,661),
  a=14 (401,737), a=15 (2,672), a=17 (83,626) — no solutions.**
  Combined with a<=11: no UPN with 3<=a<=17, a!=16,18 within caps,
  except the known a=6,18 examples. a=16 is pathological (D=65537 is
  prime; seed-mandatory gives almost no pruning) and a=18 full search
  remains infeasible — both need component-count (k) sharding next.
- 2026-12-06: `upn_fastk.cpp` adds k-sharding + seed-reservation prune
  (validated on a=1,2,6,18 controls). a=16 progress within caps:
  k<=7 complete, no solutions (k=7: 1,227,926 nodes); k=8 complete
  except the (3,5,7,13) prefix family, which exceeds 200s even sharded
  (residual: 3 more components with product ratio ~1.0156 plus the
  mandatory 65537 seed component). a=16 k>=9 untouched. The hot core
  is always the 87360 prefix 3,5,7,13 — a MITM residual solver is
  the right tool there, not deeper DFS sharding.
- 2026-12-06: **a=16, k=8 now complete within caps (no solutions).**
  Closed by: fastk shards over first/second components (all empty),
  `upn_residual.py` (exact last-component solve, validated on
  [7,13], [3], [5], [313] residuals) for the (3,5,7,13)+65537 hot
  core (residual 1.01559401, 3 more components: none), and
  max-product bounds excluding unrun prime powers (smallest prime
  <=23 since (1+1/p) over the 8 smallest primes >=29 peaks at ~1.22<2;
  3^6, 5^5+ etc. similarly <2). Note: an early residual run had a
  start-prime bug (searched only primes >65537) and reported an
  invalid empty; fixed and reran (0.2s, empty, solver validated).
  a=16 remaining: k>=9.
- 2026-12-06: `upn_fastp6.cpp` ports P6 (exact last-component solve)
  into the C++ DFS — Wall's 313 is now computed, not iterated.
  **a=18 within caps: k=11 full search (1,242,187 nodes, 10s) finds
  ONLY Wall's number** — the scout's mandatory positive control passes
  at full-search level. Also complete and empty: k in
  {1..10,12,13,15,16,17,18,19}. k=14: all shards empty except the
  (3,5,7) prefix family, still >280s. a=16 k>=9 remains beyond both
  DFS+P6 and the Python residual solver (>240s each) — CP-SAT-class
  tooling or debt-guided ordering needed there.
- 2026-12-06: **a=18 complete within caps (q<=1e7): the only UPN with
  v2(n)=18 and all odd components <=1e7 is Wall's number.** k=14 was
  the last gap: seed-mandatory (5,13,37,109 in support) forces the
  component order — after (3,5), the third prime is in {7,11,13};
  after (3,5,7), the fourth is in {11,13} (11 dies by debt: 5 and 11
  would each produce a factor 3, exceeding e_3=1; 13 explored 152k
  nodes). All prefix shards enumerated and empty; remaining prime
  powers excluded by remaining-product bounds (fourth component
  q<=111 from (1+1/q)^10 >= residual 1.0937). Independent check:
  k=11 full search finds Wall and nothing else.
- 2026-12-06: a=19 complete within caps, no solutions (892,718
  nodes, 6.5s — the large seed prime 174763 is a strong constraint).
  a=20..30 unsharded all exceed 240s; a=20 also resists k-shards
  (k=11,13,15,17): its seed 17*61681 sits mid-ordering, unlike
  a=18's early seed primes. Caveat for a>=23: seed prime of 2^a+1
  can exceed the PMAX=200000 candidate list (a=23: 2796203) — PMAX
  must be raised past the largest seed prime before claiming a
  search covers that a. Current frontier: a<=19 except a=16 (k>=9)
  classified within caps; a>=20 needs debt-guided ordering or CP-SAT.
- 2026-12-06: valuation-level repayment (subagent, proved): exact
  identity e_p = s_p + sum_j (B_{p,j} + v_p(e_j)), where d is minimal
  with q^d = -1 mod p, B = v_p(q^d+1), valid for odd p with no LTE
  exceptions (only Wieferich-type B>=2 is hard). Exponent-graph
  cycles cannot self-amplify (e -> log_p e is contracting), giving
  the conditional bound E <= max{2[(a+2)B** + log_3 a],
  (4(a+1)/ln 3)^2}: exponents on a main-graph cycle are
  O(a^2 + a B**). Wall check: e_5 = 1(seed) + 1(19) + 1(79) + 1(109)
  with all B=1 and no exponent edges — large exponents at small
  primes come from MULTIPLICITY of unit payments (up to r <= a+1
  channels), the second channel any proof must bound. Unbounded:
  B** itself (Wieferich-type) and a.
- 2026-12-06: **CP-SAT component box (new capability).** OR-Tools
  CP-SAT with the exact valuation linearisation (per odd prime r:
  sum_q v_r(q+1) x_q - sum_e e x_{r^e} = -v_r(2^a+1); v2 budget;
  at-most-one exponent per prime). Controls: a=6 finds 87360 only;
  a=18 finds Wall only then INFEASIBLE (B=1e7, 20s). Results (label
  (d) computational, solver-dependent): at B=1e7, for every a in
  1..30, the only solutions in the box are the known UPNs with
  those a (a=1: 6,90; a=2: 60; a=6: 87360; a=18: Wall) — a=16 and
  a=20..30 are INFEASIBLE in ~16s each, closing the DFS gaps at
  this box. At B=1e6, a=31..40 also infeasible (several trivially,
  where the seed prime itself exceeds the box). This matches the
  published 1e7 box result per-a; a UPN with any a in 1..30 must
  have an odd component >1e7 (or a outside 1..30).
- 2026-12-06: **Box extended to B=3e7** (1,858,694 vars, ~48s per a,
  SPF-sieve build in `upn_cpsat2.py`): for every a in 1..30, the only
  UPNs with all odd components <=3e7 are the five known (a=1: 6,90;
  a=2: 60; a=6: 87360; a=18: Wall; verified then INFEASIBLE for the
  remainder in each case). This extends the published 1e7 component
  box 3x for a<=30. Still (d) computational: any UPN with a in 1..30
  has an odd component >3e7; a>=31 untouched at this box.
- 2026-12-06: Box B=1e8 feasible (5,762,833 vars; build 141s,
  solve ~50s): a=18 finds Wall only then INFEASIBLE (3m15s total);
  a=16 and a=20 INFEASIBLE. A full a=1..30 sweep at B=1e8 is ~90 min
  sequential — worth doing once as a single batch job with an
  independent re-verifier before quoting it as a settled record.
- 2026-12-06: multiplicity attack (subagent, proved): NO bound on
  unit payments into a fixed prime follows from the valuation
  identity, both budgets, density, or the dependency graph. Proved:
  t <= e_p, t <= a+1, sum over payers of log(1+q^-f) < log 2 (so
  max payer > 1/(2^(1/t)-1) ~ t/log2), each payer ultimately
  depends on a seed singleton or a directed cycle (ancestry lemma).
  Refuted: payer distinctness across SCCs/source SCCs — a finite
  countermodel has one cyclic SCC supporting arbitrarily many
  payers of the same p. Wall's payers {19,79,109} happen to lie in
  distinct SCCs (79 inside 5's own SCC). A real bound needs
  simultaneous divisibility / size descent around cycles — a new
  ingredient, not payment counting.
- 2026-12-06: **Source-SCC seed theorem (proved).** Every source
  SCC of the dependency condensation contains a seed prime
  (p | 2^a+1). Proof: source-ness gives prod_{S} p^e = prod_S U_j^S
  <= prod u_j < prod p^e_j, contradiction if no seed input, since
  u_j <= (p^e_j+1)/2 < p^e_j termwise. Hence #source SCCs <=
  omega(2^a+1), and every SCC is seed-fed by ancestry. Exact
  log-loss identity per SCC: sum_j L_j = log seed_S + log E_S -
  sum log Leak_j, with L_j = t_j log2 - log(1+p^-e) >= log(3/2),
  so |S| log(3/2) <= log seed_S + log E_S. Wall's cycle saturates
  it: sum L_j = log 125 exactly (seed 5 x external 25). Not bounded:
  #cyclic SCCs beyond a+1 (a single seed can head long ancestry),
  and payer multiplicity still needs LTE/order arithmetic of u_j.
- 2026-12-06: Left to Solve wiki audit (wiki.lefttosolve.com API).
  Their Lean reduction R1: goal <=> H1 (Graham squarefree, published)
  + H2 (exists A: v2(n) <= A for non-squarefree odd part), using
  already-formalised sigma* product formula, SW Thm 4 (fixed-k
  finiteness, via a reusable peeling lemma: for fixed k, sets with
  prod(1+1/q)=r are finite since (1+1/m)^(k+1) -> 1 bounds the
  smallest component), and #primes <= a+2. Their H2 split (proved):
  if the repeated-prime set S is "admissible" (all z>=128,
  z>=|S|+3, prod (z+1)/(z-2-|S|) <= 2101/2097) then a<=9 outside a
  residue (4|a, 3|n, some z=2 mod 3 in N divides 2^a+1, every
  z=2 mod 3 in N has even exponent). Remaining: dense/small kernel
  (single repeated prime <2100; even S={3} open) and the residue.
  Borrow: (i) target H2 exactly; (ii) mod-3 residue arithmetic is a
  new handle — even-exponent z=2 mod 3 components cost t=1;
  (iii) our SCC/log-loss results are NOT in their library (their
  route is Graham descent, not graph theory) — complementary.
  Proposed combination: attack S={3} and the residue with our
  kernel/CP-SAT tools restricted by kernel set S; a<=9 cases from
  their theorem plus fixed-a finiteness bound the sparse side.
- 2026-12-06: **Kernel-stratified CP-SAT** (`upn_kernel.py`, borrowed
  LTS decomposition): repeated-prime set S={K} only, all other odd
  primes exponent 1. Validated: S={3},a=1 -> 90 only; S={5},a=18 ->
  Wall only. Campaign at B=1e6: S={3} INFEASIBLE for every a in
  1..40 except a=1 (also a=18 at B=1e7) — so any UPN with S={3}
  and a<=40 has a squarefree-part prime >1e6 (or 3^e>1e6).
  S={5}: infeasible at a in {1,2,6,12,20,24,30,36,40}, Wall at 18.
  This is the computational shadow of LTS's dense-kernel H1 case;
  a theoretical a-bound for S={3} remains open (their tree is
  case-bashing e_3>=7, a>=262).
- 2026-12-06: kernel model generalised to a set S (`upn_kernel.py`
  takes e.g. "3,5"). At B=1e6: S={7} infeasible at sampled a in
  1..40; S={3,5} infeasible at sampled even a in 2..40 (a=18
  correctly excluded: Wall has S={5} only). No kernel-stratified
  example beyond the known two in any tested slice.
- 2026-12-06: residue x log-loss (subagent; (A)=LTS residue as
  black box, @adammcarter). Proved: even exponent => t=1 exactly;
  full mod-3 table for u=(p^e+1)/2^t — p=1 mod3 never pays 3,
  p=2 mod3 with e odd forces edge to 3, p=2 mod3 with e even has
  u=1 mod3 (even class-2 multiplicity in u). No Z/2 grading of the
  graph, only a parity cocycle; colour-2 seed forced by 4|a
  (2^a+1=2 mod3), colour-1 seed not forced. New quantitative
  consequence: even-exponent components contribute delta-mass at
  most log(12/pi^2)=0.195 (Euler product over distinct primes,
  e>=2), while residue needs >=0.437, so at least TWO odd-exponent
  components must exist in the residue case. No bound on a from
  (A)+(B): four slacks identified (large-prime even components
  are delta-free, single high-v2 carrier, seed_S can be ~2^a,
  E_S/Leak signs not in (B)). Wall's 5^4 is the unique even-e
  component in the known five and matches P1/P2 exactly.
- 2026-12-06: general box extended upward: B=1e6 infeasible for
  every a in 31..60 sampled (all of 31..60 in fact; several are
  trivial since a prime factor of 2^a+1 exceeds the box and must
  itself be a component). Note the model drops seed-prime equations
  for seed primes outside the candidate set, i.e. it is a
  relaxation there — infeasibility of the relaxation still implies
  infeasibility in the box; all found solutions are sigma*-verified.
- 2026-12-06: **B=1e8 sweep for a<=30 complete** (`upn_sweep1e8.py`,
  3077s total, factorisation cached once): for every a in 1..30 the
  only in-box UPNs are the five known (a=1: 90,6; a=2: 60; a=6:
  87360; a=18: Wall — a=16,18,20 run separately, same outcome).
  Independent spot-check of a=12 with the per-a builder
  (`upn_cpsat2.py`): INFEASIBLE, agreeing. Headline (d):
  **any unitary perfect number with 1<=a<=30 has an odd prime-power
  component > 1e8**, unless it is one of the five known. This
  extends the published 1e7 box tenfold for a<=30. Solver-dependent;
  quote with an independent re-run before treating as settled.
- 2026-12-06 (online re-check): no new external result; status
  open everywhere (Hargrave Dec 2026 remains the newest claim).
  Box at B=1e7 now covers a=31..40,42,44,46,48,50,55,60 — all
  infeasible, extending the a<=30 classification upward at that box.
- 2026-12-06: B=3e7 spot extension upward: a=31,34,38,42 all
  infeasible (no in-box UPN at those a in the larger box either).
- 2026-12-06: B=3e7 upward: a=32,36,40,44 also infeasible.
- 2026-12-06: carrier trichotomy (subagent, proved). Component
  with t=v2(p^e+1)>=2: e is odd and t=v2(p+1) exactly (even e
  gives t=1). e=1 carriers DESCEND strictly (u=(p+1)/2^t < p);
  the naive "carrier forces a large prime" claim is FALSE
  (Wall 79: t=4, u=5; arithmetic example 359: t=3, u=45). Odd
  e>=3 carriers force a Zsigmondy prime q=1 mod 2e, q>=2e+1,
  with no size comparison to p (19^3 -> S=343=7^3). Counting:
  N_{>=T} <= (a+1)/T, unimprovable from budget/closure/product
  alone (no injectivity: 79->5 and 19->5 share a target). All
  t>=2 components in the known five have e=1. Stronger carrier
  bounds need SW largest-prime valuation induction, not growth
  chains.
- 2026-12-06: B=3e7 upward: a=33,37,41,46 also infeasible.
- 2026-12-06: SW largest-prime induction (subagent, proved):
  P=max prime: P | 2^a+1 or P | q_j+1 for p_j<P; descending
  payer has e>=2 and q>=P-1. Corrections to naive claims: payer
  exponent e is NOT <= (P-1)/2 locally (counterexample 3^6=-1
  mod 5, s=2, e/s=3 odd — the odd quotient e/s is uncontrolled);
  globally Zsigmondy gives e_i <= (P-1)/2 for every i (circular
  with (1), a mutual recursion, not a bound). Payer chains: seed
  termination, e=1 ASCENT, or e>=2 descent — Wall walk
  313->5->79->157->13... shows ascent, not pure descent. Closed
  SCCs (no seed/external input) are impossible by log-loss
  (LHS >= |S| log2 > RHS), strengthening source-SCC theorem.
  Diagnosis: induction is a-relative everywhere; it nowhere
  bounds a, and gives bounds far weaker than our searches
  (which do real work via exact ILP closure). Unconditional
  proof needs an ingredient bounding a itself.
- 2026-12-06: B=3e7 upward: a=35,39,43,48 also infeasible.
- 2026-12-06: seed Zsigmondy (subagent + own data to a=30):
  for a != 3, 2^a+1 has a primitive prime divisor p with
  ord_p(2)=2a, hence p=1 mod 2a, p>=2a+1, forced into the support
  (a=3 is the Zsigmondy exception: 2^3+1=9). Verified by factoring
  2^a+1 and computing orders for a<=30 (e.g. a=18: 37,109;
  a=16: 65537; a=28: 15790321). Verdict: this forces a large seed
  prime but NO bound on a from the scalar identities (product,
  t-sum, e_i<=(P-1)/2) — they remain feasible for arbitrarily
  large prime a. Any a-bound must use the prime-by-prime odd-part
  production identity, not scalar budgets.
- 2026-12-06: B=1e8 extended upward: a=31 and a=32 also empty
  (only-known-five statement now covers a<=32 at B=1e8).
- 2026-12-06: B=1e8 upward: a=33, a=34 also empty (coverage
  now a<=34 at B=1e8).
- 2026-12-06: B=1e8 upward: a=36, a=38 also empty (coverage
  a<=38 even/1..34 all; odds 35,37 at B=3e7).
- 2026-12-06: B=1e8 upward completed to a=38: a=35, a=37 also
  empty. Clean statement: for a<=38, in-box (components<=1e8)
  UPNs are exactly the five known.
- 2026-12-06: B=1e8 coverage extended to a=40 (a=39,40 empty).
- 2026-12-06: B=1e8 coverage to a=42 (a=41,42 empty).
- 2026-12-06: B=1e8 coverage to a=44 (a=43,44 empty).
- 2026-12-06: B=1e8 coverage to a=46 (a=45,46 empty).
- 2026-12-06: **B=1e8 coverage now complete for a<=60** (batch
  a=47..60 all empty, 1460s). Consolidated headline (d):
  for 1<=a<=60, any unitary perfect number with all odd
  prime-power components <=1e8 is one of the five known
  (6, 60, 90, 87360, Wall's). Equivalently a sixth UPN either
  has a>60 or an odd component >1e8. Ten times the published
  1e7 component box, over a up to 60.
- 2026-12-06: independent re-verification spot-checks of the
  B=1e8 headline with the second builder (`upn_cpsat2.py`,
  per-a model construction): a=12, a=24, a=47 all INFEASIBLE,
  agreeing with the sweep builder. Headline stands with two
  independent code paths for the sampled values.
- 2026-12-06: B=1e7 box extended to a=61..72 — all infeasible.
- 2026-12-06: B=1e7 box extended to a=73..80 — all infeasible.
- 2026-12-06: production at a primitive seed prime (subagent;
  full paper `production-at-primitive-prime.md`). For a<=60,
  all 98 primitive incidences have v_P(2^a+1)=1 (double-checked
  mod P^2), so an unpaid primitive prime has exponent exactly 1.
  Payers of P are distinct components q>=P-1>=2a costing budget,
  but their number can be 0. Abstract feasibility construction
  satisfies production-at-P, k<=a+1, t-sum, exact product budget,
  all-seeds-in-support for arbitrarily large prime a: the single-P
  row cannot bound a either. What remains is the full coupled
  system (all rows jointly + integrality of q_j+1).
- 2026-12-06: B=1e7 box extended to a=81..88 — all infeasible.
- 2026-12-06: B=1e8 upward: a=61 empty (a=62 pending).
- 2026-12-06: coupled system / Hall attempt (subagent, proved):
  for any prime set S, Dem(S) = Seed_S * Int(S) * Ext(S)
  exactly, D(S)=Seed_S*Ext(S) >= 1. But log D(S) >= 0 is a 0-1
  linear combination of the singleton production equations —
  Hall aggregation adds NO independent linear information.
  Sorting attempt defeated inside Wall: the largest prime 313
  is paid entirely by 5^4 (small prime, large exponent). Full
  subset scan of all five known UPNs (2069 nonempty S): no
  D(S)=1; minimum deficit D=3 in every example. What remains is
  per-column arithmetic: u_j * 2^{t_j} = p_j^{e_j}+1 exactly
  with its order conditions — aggregation discards it.
- 2026-12-06: B=1e8 upward: a=62, a=63 empty (batch to 66
  running).
- 2026-12-06: per-column arithmetic (subagent; paper +
  script `erdos-1052-per-column-arithmetic.*`). Lemma: for a
  Zsigmondy primitive prime r of p^e (ord=2e), e_r = s_r + A_r
  + Pay(r), A_r=v_r(p^e+1); lifted A_r>=2 forces r repeated
  with e_r>=2+s_r. Generation contradiction BLOCKED by three
  named gaps: (G1) only 5.9% of e>=3 components (p^e<=1e6)
  have a lifted primitive prime — premise false; (G2)
  generated primes need not be distinct; (G3) generated
  repeated prime only has exponent>=2, so e>=3 lifting does
  not re-apply. Stats: 420 incidences, A_r=1 in 93.8%.
- 2026-12-06: B=1e8 coverage extended to a=66 (a=62..66 all
  empty; headline now a<=66 at B=1e8).
- 2026-12-06: B=1e8 coverage extended to a=72 (batch 67..72
  all empty).
- 2026-12-06: B=1e8 coverage extended to a=80 (batch 73..80
  all empty). Headline now: a<=80 at B=1e8 contains exactly
  the five known UPNs.
- 2026-12-06: B=1e8 coverage extended to a=90 (batch 81..90
  all empty).
- 2026-12-06: **B=1e8 coverage complete to a=100** (batch
  91..100 all empty). Consolidated: for 1<=a<=100, the only
  UPNs with all odd components <=1e8 are the five known.
- 2026-12-06: B=1e8 coverage extended to a=110 (batch
  101..110 all empty).
- 2026-12-06: B=1e8 coverage extended to a=120 (batch
  111..120 all empty).
- 2026-12-06: B=1e8 coverage extended to a=130 (batch
  121..130 all empty).
- 2026-12-06: B=1e8 coverage extended to a=140 (batch
  131..140 all empty).
- 2026-12-06: B=1e8 coverage extended to a=150 (batch
  141..150 all empty). For 1<=a<=150 the in-box (components
  <=1e8) UPNs are exactly the five known.
- 2026-12-06: B=1e8 coverage extended to a=160 (batch
  151..160 all empty).
- 2026-12-06: B=1e8 coverage extended to a=175 (batch
  161..175 all empty).
- 2026-12-06: B=1e8 coverage extended to a=190 (batch
  176..190 all empty).
- 2026-12-06: **B=1e8 coverage complete to a=200** (batch
  191..200 all empty). Consolidated headline (d): for
  1<=a<=200, the only UPNs with all odd prime-power
  components <=1e8 are the five known. A sixth UPN has
  a>200 or an odd component >1e8.
- 2026-12-06: re-verification spot-check at the a=200
  milestone: a=150 with the second builder INFEASIBLE,
  agreeing with the sweep.
- 2026-12-06: B=1e8 coverage extended to a=215 (batch
  201..215 all empty).
- 2026-12-06: B=1e8 coverage extended to a=230 (batch
  216..230 all empty).
- 2026-12-07: B=1e8 coverage extended to a=245 (batch
  231..245 all empty; a=239 was a hard solve, 760s, still
  infeasible).
- 2026-12-07: **CORRECTION / audit flag.** The sweep script
  capped each CP-SAT solve at 600s and printed only the
  solution list, so a timeout (UNKNOWN) would look like an
  empty result. Re-examination of elapsed times: every
  reported a had elapsed_a ~90-140s (build-dominated, solve
  returned quickly) EXCEPT a=239 (760s), which is therefore
  **provisional, not proved infeasible**, pending the status-
  visible re-run now in progress (script patched: status
  logging + 3600s cap). a=259, a=260 were stopped mid-audit
  and are likewise unclaimed. All other results used solvers
  that printed INFEASIBLE explicitly, or DFS — unaffected.
- 2026-12-07: **audit closed.** Status-visible re-runs
  (3600s cap, STATUS printed): a=239 INFEASIBLE (758s),
  a=259 INFEASIBLE (7539s elapsed incl. build — a very hard
  solve), a=260 INFEASIBLE (113s). The a=239 flag is lifted;
  it was a slow solve, not a timeout. Retro-check of all
  other sweep entries: elapsed_a <= 140s except a=239, so
  no other value could have hit the old 600s cap. Sweep
  script now logs solver status per solve. Headline
  extended: B=1e8 coverage now a<=260 (246..258, 259, 260
  all empty in the batch/audit runs).
- 2026-12-07: B=1e8 coverage extended to a=275 (batch
  261..275, every solver status INFEASIBLE on the
  status-logging script).
- 2026-12-07: B=1e8 coverage extended to a=290 (batch
  276..290, all INFEASIBLE status-visible).
