# Erdős 1052 — Per-column arithmetic: order conditions, LTE, and lifting at primitive primes

**Verdict.** The per-column lemma is proved: for a component $p^e$ ($p$ odd) and a
Zsigmondy primitive prime $r\mid p^e+1$ ($\operatorname{ord}_r(p)=2e$),
$$e_r \;=\; s_r + A_r + \mathrm{Pay}(r),\qquad A_r:=v_r(p^e+1),\ \mathrm{Pay}(r)\ge 0,$$
where $e_r$ is the exponent of $r$ in $n$ and $s_r=v_r(2^a+1)$. Hence a
*lifted* primitive prime ($A_r\ge2$) forces $e_r\ge 2+s_r$: $r$ is a repeated
prime distinct from $p$. One step — no iteration — already contradicts the
kernel regime **if** that regime allows at most one repeated prime and the
source is its sole repeated prime with $e=3$.

Unconditionally, a "repeated-prime generation vs kernel restriction"
contradiction is **blocked**, and the block is named exactly in §5:
**(G1)** the premise "every $e\ge3$ component has a lifted primitive prime" is
false as arithmetic (5.9% of $e\ge3$ components with $p^e\le10^6$ have one;
94.1% have none — e.g. $(3,3)$, $(5,4)$); **(G2)** generation need not produce
distinct primes (collisions and cycles are possible); **(G3)** a generated
repeated prime is only guaranteed exponent $\ge2$, so an $e\ge3$-only lifting
hypothesis does not re-apply to it. Computation: 420 primitive incidences over
218 components ($p$ odd, $e\ge2$, $p^e\le10^6$): $A_r=1$ in 394 (93.8%),
$A_r\ge2$ in 26 (6.2%); per component, 26/218 (11.9%) have any lifted primitive
prime and 192/218 (88.1%) have none. "Unlifted generic" is the norm.

Everything below is proved/computed except items marked **[Speculation]** and
the kernel restriction **(K)**, which is taken as the brief's hypothesis
(Graham/Hargrave: squarefree classified; one repeated prime with exponent
$\in\{2,3\}$ classified), not re-derived from the primary literature here.

---

## 1. Setup and the order/LTE lemma (all $r\mid p^e+1$)

Let $n=2^a\prod_{i=1}^k p_i^{e_i}$ be unitary perfect, $p_i$ distinct odd
primes, $q_i=p_i^{e_i}$, $q_i+1=2^{t_i}u_i$ ($u_i$ odd). From
$(2^a+1)\prod_i(q_i+1)=2^{a+1}\prod_i q_i$ ($\dagger$), comparing $v_r$ for
odd $r$ gives the production identity, with $s_r=v_r(2^a+1)\ge0$ and
$e_r$ the exponent of $r$ in $n$ ($0$ if $r\notin\{p_i\}$):

$$e_r \;=\; s_r+\sum_{i=1}^k v_r(q_i+1). \tag{Prod$_r$}$$

Closure (from $\dagger$): every odd prime divisor of every $q_i+1$ and of
$2^a+1$ lies in the support $\{p_i\}$.

**Lemma 1.1 (order condition + LTE; proved).** Let $p,r$ be odd primes,
$r\mid p^e+1$, $A=v_r(p^e+1)\ge1$. Then there is a minimal $d\ge1$ with
$p^d\equiv-1\pmod r$; it satisfies $d\mid e$, $e/d$ is odd, and

$$v_r(p^e+1)=v_r(p^d+1)+v_r(e/d).$$

*Proof.* The set $\{d\ge1:p^d\equiv-1\pmod r\}$ is nonempty ($e$ is in it);
let $d$ be its minimum. Then $p^d$ has order $2$ in $\mathbf F_r^\times$, so
$\operatorname{ord}_r(p)=2d$. Since $p^e\equiv-1$ also has order $2$,
$2=\operatorname{ord}(p^e)=2d/\gcd(2d,e)$, so $\gcd(2d,e)=d$, i.e. $d\mid e$
and $e/d$ is odd (if $e/d$ were even, $\gcd(2d,e)$ would be $2d$). Write
$e=d\,m$, $m$ odd, and set $x=p^d\equiv-1\pmod r$. Then $p^e+1=x^m+1$, and
LTE for the odd prime $r\mid x+1$, $r\nmid x$, $m$ odd gives
$v_r(x^m+1)=v_r(x+1)+v_r(m)$. ∎

Consequences per column: writing $q=p^e$, $q+1=2^t u$, every odd prime
$r\mid u$ is "explained" by a minimal $d\mid e$ with $e/d$ odd, and its
valuation splits into a *base valuation* $v_r(p^d+1)$ plus an *LTE boost*
$v_r(e/d)$. The boost can create $A\ge2$ from base $1$ when $r\mid e/d$ —
but only for non-primitive $r$ (see §2).

**Computational verification.** Lemma 1.1 was checked exhaustively (SymPy
`factorint`/`n_order`, minimal $d$ by direct search) for **all** odd
$r\mid p^e+1$ with $p$ odd prime, $e\ge1$, $p^e\le10^6$:
198,141 checks, 0 failures (minimal $d$ exists, $d\mid e$, $e/d$ odd, LTE
equality exact in every case).

## 2. The primitive column: Zsigmondy, exceptions, and lifting

**Primitive prime.** For a component $(p,e)$, $e\ge2$, a primitive prime is
$r\mid p^e+1$ with $\operatorname{ord}_r(p)=2e$. Then $p^e\equiv-1\pmod r$,
$2e\mid r-1$, so $r\equiv1\pmod{2e}$, $r\ge2e+1$, and $r\ne p$.

**Existence and exact exceptions.** Zsigmondy applied to $p^{2e}-1$
($N=2e\ge4$) gives a primitive prime divisor except for $(p,N)=(2,6)$ and
$N=2$. For odd $p$ and $e\ge2$ neither occurs ($p=2$ is the separate
$2^a$-component, not an odd component; $N=2$ is $e=1$). Checks of the cases
named in the brief:

| $(p,e)$ | $p^e+1$ | primitive $r$ | $\operatorname{ord}_r(p)$ | $A_r$ | lifted? |
|---|---|---|---|---|---|
| $(3,2)$ | $10=2\cdot5$ | $5$ | $4$ | $1$ | no |
| $(7,2)$ | $50=2\cdot5^2$ | $5$ | $4$ | $2$ | **yes** |
| $(2,3)$ | $9$ | — | — | — | excluded ($p=2$) |

The $(7,2)$ example is genuine arithmetic ($7^2\equiv-1\pmod{25}$) in a
prime power that occurs in no known unitary perfect number. Note that
Zsigmondy gives *existence, not uniqueness*: 153 of the 218 computed
components have $\ge2$ primitive primes (e.g. $(47,2)$ has $5,13,17$), so
"the primitive prime" below always means a chosen one, and hypotheses must
say *any* vs *all*.

**Definition.** A primitive prime $r$ is *lifted* (for $(p,e)$) if
$A_r=v_r(p^e+1)\ge2$, i.e. $r^2\mid p^e+1$. For primitive $r$, Lemma 1.1 has
$d=e$ and $e/d=1$: **LTE contributes nothing at a primitive prime.**
$A_r\ge2$ is therefore a pure Wieferich-type congruence
$p^e\equiv-1\pmod{r^2}$ (order of $p$ not lifting from $r$ to $r^2$), exactly
as at primitive seed primes of $2^a+1$ in the earlier single-prime analysis.
This is the key difference from non-primitive $r$, where §1's LTE boost
$v_r(e/d)$ can force $A\ge2$ (e.g. $v_3(5^3+1)=v_3(5+1)+v_3(3)=2$).

**Lemma 2.1 (strongest per-column lemma; proved).** Let $(p,e)$, $e\ge2$, be
a component of a unitary perfect number, $r$ a primitive prime for it,
$A_r=v_r(p^e+1)$, $s_r=v_r(2^a+1)$, and
$\mathrm{Pay}(r)=\sum_{j:\,p_j\ne p,r}v_r(q_j+1)\ge0$. Then $r$ is in the
support, $r\ne p$, and

$$e_r \;=\; s_r + A_r + \mathrm{Pay}(r)\;\ge\; s_r + A_r.$$

In particular: (i) if $A_r\ge2$ (lifted), then $e_r\ge2$: **$r$ is a repeated
prime distinct from the already-repeated $p$**; (ii) if $A_r\ge4$, or
$A_r\ge2$ with $s_r+\mathrm{Pay}(r)\ge2$, then $e_r\ge4$; (iii) in the
generic unlifted case $A_r=1$: $e_r=1+s_r+\mathrm{Pay}(r)$, so $r$ is
repeated **iff** it is seed-paid or paid by another component.

*Proof.* (Prod$_r$) with the sum split: the source component contributes
$v_r(p^e+1)=A_r$; the $r$-component itself contributes $v_r(r^{e_r}+1)=0$;
all other terms are $\ge0$. $r$ is in the support by closure; $r\ne p$ since
$\gcd(p^e,p^e+1)=1$. ∎

Payment terms can only increase $e_r$; nothing can cancel $A_r$. This is
the exact per-column bound the brief asked for. Note also the unlifted
case (iii) shifts, but does not remove, the burden: a repeated primitive
prime must be paid for elsewhere (seed or another column, possibly in a
cycle — $n=90$ has $5$ paid by $3^2$ and $3$ paid back by $5$).

## 3. Generation: what one step proves, and why iteration stops

Call a prime **repeated** if its exponent in $n$ is $\ge2$; let $R$ be the
set of repeated primes. A component $(p,e)$ with $e\ge2$ has $p\in R$ by
definition. Lemma 2.1(i) says a lifted primitive prime of such a component
is a *second* element of $R$, distinct from $p$.

**Theorem 3.1 (conditional; proved from (K) + (H)).** Assume

- **(K)** the kernel restriction: $|R|\le1$, and if $|R|=1$ its exponent is
  in $\{2,3\}$ (the brief's Graham/Hargrave regime); and
- **(H$_{\exists}$)** every component with $e\ge3$ has at least one lifted
  primitive prime.

Then $n$ has **no** component with $e\ge3$: it is squarefree in the odd part
or has exactly one repeated prime, of exponent exactly $2$.

*Proof.* If $(p,e)$ has $e\ge3$, then $p\in R$. By (H$_{\exists}$) some
primitive $r$ of it is lifted; by Lemma 2.1, $r\in R$ and $r\ne p$, so
$|R|\ge2$, contradicting (K). (If $e\ge4$, the exponent alone already
contradicts (K)'s $\{2,3\}$ clause.) Hence all $e\le2$; with (K), at most
one $e=2$ and the rest $e=1$. ∎

So *under (H$_{\exists}$)*, the $e=3$ kernel subcase is eliminated in one
step and only the classified squarefree and single-square cases remain.
Iteration ("generation") is not needed for this — and, as stated, it cannot
be pushed further:

**Proposition 3.2 (iteration barriers; proved as abstract obstructions).**

1. **Exponent drop.** A generated repeated prime $r$ is guaranteed only
   $e_r\ge2$ (Lemma 2.1). If its exponent is exactly $2$,
   (H$_{\exists}$) — an $e\ge3$ hypothesis — does not apply to $(r,e_r)$,
   and the chain stops. The stop case is precisely the single-square kernel
   case that (K) allows, so no contradiction arises.
2. **Collisions.** The map source $\mapsto$ primitive prime is not
   injective. Computed examples: $r=5$ is a primitive prime for both
   $(3,2)$ and $(7,2)$ ($\operatorname{ord}_5(3)=\operatorname{ord}_5(7)=4$),
   and is *lifted* for both $(43,2)$ ($43^2+1=2\cdot5^2\cdot37$) and
   $(107,2)$ ($107^2+1=2\cdot5^2\cdot229$): two lifted sources generate the
   *same* repeated prime $5$, not two distinct ones.
3. **Cycles.** Choosing one lifted primitive prime per $e\ge3$ source gives
   a functional digraph $f$ on a finite set with $f(x)\ne x$. Such a graph
   must eventually cycle; it need not produce unboundedly many distinct
   vertices (a 2-cycle $f(p)=r$, $f(r)=p$ is consistent with everything in
   §2). Directed cycles in the payment graph are not hypothetical: $n=90$
   is one ($3^2\to5\to3^2$). Hence "iterate and count distinct repeated
   primes" has no well-founded measure and cannot, by itself, force
   $|R|\ge3$.

## 4. Computation: how often is a primitive prime lifted? ($p^e\le10^6$)

**Method (two independent implementations, agreeing exactly).**
(i) SymPy `factorint`/`n_order` over all odd primes $p$, $e\ge2$,
$p^e\le10^6$ (script:
[erdos-1052-per-column-arithmetic.py](erdos-1052-per-column-arithmetic.py));
(ii) a from-scratch recount with trial division and brute-force orders.
Both give: **218 components, 420 primitive incidences, 26 lifted.**
Every component has $\ge1$ primitive prime (confirming §2: no Zsigmondy
exception for odd $p$, $e\ge2$, in range — and the theorem says none at all).
Sampling caveat: $p^e\le10^6$ couples $p$ and $e$ (for $e\ge4$, $p\le31$),
so high-$e$ rows are small, biased samples, not estimates for large $p$.

**Distribution of $A_r$ over primitive incidences.**

| $A_r$ | 1 | 2 | 3 | 4 | $\ge5$ |
|---|---|---|---|---|---|
| incidences | 394 | 20 | 4 | 2 | 0 |

Lifted incidences: 26/420 = 6.2%. Per component: any-lifted 26/218 = 11.9%
(the any-rate exceeds the incidence rate because most components have
several primitive primes); all-primitive-primes-lifted only 5/218:
$(7,2), (41,2), (239,2), (19,3), (23,3)$.

**By exponent.**

| $e$ | components | incidences | $A_r$ distribution | any-lifted |
|---|---|---|---|---|
| 2 | 167 | 348 | 1:325, 2:18, 3:3, 4:2 | 23 (13.8%) |
| 3 | 24 | 34 | 1:31, 2:2, 3:1 | 3 (12.5%) |
| $\ge4$ | 27 | 38 | 1:38 | 0 (0.0%) |
| $\ge3$ total | 51 | 72 | 1:69, 2:2, 3:1 | **3 (5.9%)** |

Lifted incidences are dominated by small $r$: $r=5$ accounts for 18/26
(incidence rate 18/88 = 20.5% at $r=5$; $r=13$: 3/32; $r=7$: 2/10;
$r=17$: 2/24; $r=29$: 1/13; all other $r$: 0). This matches the
$1/r$-type heuristic ($\sum_{\text{incidences}}1/r\approx25.0$ vs 26
observed) — **[Speculation]** as a heuristic for larger ranges; it is not
evidence about any specific large component. The three $e\ge3$ lifted
components are $(19,3)$ ($19^3+1=2^3\cdot7^3$, $A_7=3$), $(23,3)$
($A_{13}=2$), $(31,3)$ ($A_7=2$).

**Known unitary perfect numbers (computed).** The only $e\ge2$ components
in the five known examples are $(3,2)$ in $n=90$ ($A_5=1$) and $(5,4)$ in
Wall's fifth ($5^4+1=2\cdot313$, $A_{313}=1$): both unlifted, consistent
with Lemma 2.1 + (K) (each is the sole repeated prime of its $n$).

## 5. Is the contradiction reachable? Exact gaps

**Reachable (conditional):** Theorem 3.1. Given (K) and
(H$_{\exists}$), the $e\ge3$ cases collapse to the classified kernel cases
in one step. Lemma 2.1 also gives, unconditionally, the sharp per-column
alternative: a sole repeated component of exponent $3$ in a (K)-regime $n$
must have *all* primitive primes unlifted ($A_r=1$), and then its primitive
prime $r$ satisfies $e_r=1$ unless seed-/cross-paid (§2(iii)) — a concrete,
checkable per-column constraint on any hypothetical example.

**Blocked (unconditional), by three exact gaps:**

- **(G1) (H$_{\exists}$) is false, not merely unproved.** 48/51 computed
  $e\ge3$ components have *no* lifted primitive prime; explicit
  counterexamples: $(3,3)$ ($28=2^2\cdot7$, $A_7=1$), $(3,4)$
  ($82=2\cdot41$, $A_{41}=1$), $(5,3)$ ($A_7=1$), $(5,4)$ ($A_{313}=1$),
  $(3,5)$ ($A_{61}=1$). Lifting at a primitive prime is a Wieferich-type
  congruence with no LTE mechanism behind it (§2), and computation says it
  is the 6% exception, not the rule. Any proof of a UPN-specific version
  ("the $e\ge3$ components that actually occur in a unitary perfect number
  are lifted") would have to use global closure ($\dagger$), not
  per-column arithmetic — per-column, the generic component is unlifted.
- **(G2) Distinctness.** Even where lifting occurs, generated primes can
  collide (two sources $\to$ same $r=5$, §3.2) or cycle ($n=90$-type), so
  no counting argument forces $|R|$ to grow beyond $2$ by iteration.
  Bridging this needs an injectivity/acyclicity input that per-column
  arithmetic does not supply (and the payment graph is known to have
  cycles in genuine examples).
- **(G3) Exponent drop.** Generation guarantees $e_r\ge2$, not $\ge3$; the
  natural invariant is not preserved, so an $e\ge3$ hypothesis cannot be
  iterated. Forcing $e_r\ge3$ would require $A_r\ge3$ or
  $s_r+\mathrm{Pay}(r)\ge1$ on top of $A_r\ge2$ — computed $A_r\ge3$ occurs
  in only 6/420 incidences, and payments are exactly what cycles make
  uncontrollable per-column.

**Bottom line.** Per-column arithmetic proves the clean implication
*lifted primitive $\Rightarrow$ new repeated prime* (Lemma 2.1) and, with
the kernel restriction as a hypothesis, eliminates $e=3$ sole-repeated
components whose primitive prime lifts (Theorem 3.1). It does not yield an
unconditional contradiction: the lifting premise fails generically
(G1, computed), and the generation process cannot be iterated into a
proliferation (G2, G3). The remaining route would have to show that
*closure in an actual UPN* forces lifting (or seed/cross-payment) at the
primitive prime of an $e\ge3$ component — a global, not per-column, input.
That statement is currently **[Speculation]**, unsupported by the
$p^e\le10^6$ data, where unlifted is the overwhelming norm.

## 6. Reproducibility

- Counts in §4 were produced by
  [erdos-1052-per-column-arithmetic.py](erdos-1052-per-column-arithmetic.py)
  (SymPy) and independently re-derived with trial division + brute-force
  multiplicative orders (identical: 218 / 420 / $A_r$ = 394,20,4,2 / 26
  lifted / 3 of 51 for $e\ge3$).
- Lemma 1.1 (order + LTE) verified on all 198,141 pairs
  $(p^e, r)$, $r\mid p^e+1$ odd, $p^e\le10^6$, $e\ge1$: 0 failures.
- Brief's examples recomputed: $(7,2)$: $50=2\cdot5^2$,
  $\operatorname{ord}_5(7)=4$, lifted; $(3,2)$: $10=2\cdot5$,
  $\operatorname{ord}_5(3)=4$, $A_5=1$.
- Known-UPN $e\ge2$ components $(3,2)$, $(5,4)$ recomputed unlifted.
