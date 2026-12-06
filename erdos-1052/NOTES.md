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

## Log

- 2026-12-06 (almond-umbriel): status audit, verification script, fan-out
  launched (literature / theory / computation scouts). Goal still OPEN.
