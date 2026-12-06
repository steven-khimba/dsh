# Erdős 1052 — Production at a primitive seed prime

**Verdict (proved, except where marked [Speculation]).** Production at one
primitive seed prime $P$ cannot upper-bound $a$. Computationally, for
$1\le a\le60$, $a\ne3$, every primitive prime divisor $P$ of $2^a+1$
($\operatorname{ord}_P(2)=2a$) has $v_P(2^a+1)=1$: 98 incidences, none
$\ge2$, independently checked by $2^a\not\equiv-1\pmod{P^2}$. Hence, if no
component pays $P$, its exponent in $n$ is forced to be exactly $1$ in
that range. If components do pay $P$, each payer is a distinct component
$q\ge P-1\ge2a$ costing at least $1$ of the budget $\sum t_i=a+1$, but
the number/weight of payers is not forced to be large — it can be $0$.
The payment recursion terminates at seed-paid primes or in directed
cycles (a cycle occurs in the genuine solution $n=90$), so it has no
well-founded measure. An abstract feasibility construction (§6) satisfies
the production-at-$P$ identity, $k\le a+1$, $\sum t_i=a+1$, the exact
log-product budget, all-seeds-in-support, and the payer size bounds,
for arbitrarily large (prime) $a$. Therefore none of the constraints
(i)–(iii) in the brief, alone or combined as stated, yields an upper
bound on $a$. What could still bound $a$ must use other primes'
production rows, integrality/congruence of $q_j+1$, or global structure
beyond the single-$P$ row — that is the full system, not this row.

---

## 1. Setup and the production identity at $P$

Let $n=2^a\prod_{i=1}^k q_i$, $q_i=p_i^{e_i}$, $p_i$ distinct odd primes,
be unitary perfect: $(2^a+1)\prod_i(q_i+1)=2^{a+1}\prod_i q_i$ ($\dagger$).
Write $t_i=v_2(q_i+1)$; comparing $v_2$ in ($\dagger$) gives
$\sum_i t_i=a+1$, hence $k\le a+1$ since $t_i\ge1$.

A **seed** prime is a prime divisor of $2^a+1$; comparing odd valuations
in ($\dagger$) shows every seed lies in the support $\{p_i\}$.
$P$ is **primitive** if $\operatorname{ord}_P(2)=2a$. Such a $P$ exists
for every $a\ne3$: Zsigmondy applied to $2^{2a}-1$ gives a primitive
prime divisor except for $2a=6$ ($a=3$: $2^6-1=3^2\cdot7$,
$\operatorname{ord}_7(2)=3$, $\operatorname{ord}_3(2)=2$), and a
primitive prime divisor of $2^{2a}-1$ satisfies $2^a\equiv-1\pmod P$,
i.e. $P\mid2^a+1$. Then $2a\mid P-1$, so

$$P\equiv1\pmod{2a},\qquad P\ge2a+1.$$

Write $F$ for the exponent of $P$ in $n$ (so $P^F$ is the $P$-component)
and $s_0=v_P(2^a+1)\ge1$. Comparing $v_P$ in ($\dagger$):

$$F \;=\; s_0 \;+\; \sum_{j=1}^k v_P(q_j+1). \tag{Prod$_P$}$$

The term from the $P$-component itself is $v_P(P^F+1)=0$. Call $j$ a
**payer** of $P$ if $p_j\ne P$ and $w_j:=v_P(q_j+1)\ge1$.

## 2. Computation: $v_P(2^a+1)$ for primitive $P$, $a\le60$

Method (reproduced twice, agreeing): (i) exact factorisation of
$2^a+1$ (SymPy `factorint`), $P$ selected by `n_order(2,P)==2a`,
$v_P$ read from the factorisation; (ii) independent check
$2^a\bmod P^2\ne P^2-1$ for every primitive incidence. Only $a=3$ has
no primitive $P$. **Result: all 98 primitive incidences have $v_P=1$.**

| $a$ | $2^a+1$ | primitive $P$ ($v_P$) | max $v_P$ |
|---|---|---|---|
| 1 | $3$ | 3 (v=1) | 1 |
| 2 | $5$ | 5 (v=1) | 1 |
| 3 | $3^{2}$ | none | — |
| 4 | $17$ | 17 (v=1) | 1 |
| 5 | $3 \cdot 11$ | 11 (v=1) | 1 |
| 6 | $5 \cdot 13$ | 13 (v=1) | 1 |
| 7 | $3 \cdot 43$ | 43 (v=1) | 1 |
| 8 | $257$ | 257 (v=1) | 1 |
| 9 | $3^{3} \cdot 19$ | 19 (v=1) | 1 |
| 10 | $5^{2} \cdot 41$ | 41 (v=1) | 1 |
| 11 | $3 \cdot 683$ | 683 (v=1) | 1 |
| 12 | $17 \cdot 241$ | 241 (v=1) | 1 |
| 13 | $3 \cdot 2731$ | 2731 (v=1) | 1 |
| 14 | $5 \cdot 29 \cdot 113$ | 29 (v=1), 113 (v=1) | 1 |
| 15 | $3^{2} \cdot 11 \cdot 331$ | 331 (v=1) | 1 |
| 16 | $65537$ | 65537 (v=1) | 1 |
| 17 | $3 \cdot 43691$ | 43691 (v=1) | 1 |
| 18 | $5 \cdot 13 \cdot 37 \cdot 109$ | 37 (v=1), 109 (v=1) | 1 |
| 19 | $3 \cdot 174763$ | 174763 (v=1) | 1 |
| 20 | $17 \cdot 61681$ | 61681 (v=1) | 1 |
| 21 | $3^{2} \cdot 43 \cdot 5419$ | 5419 (v=1) | 1 |
| 22 | $5 \cdot 397 \cdot 2113$ | 397 (v=1), 2113 (v=1) | 1 |
| 23 | $3 \cdot 2796203$ | 2796203 (v=1) | 1 |
| 24 | $97 \cdot 257 \cdot 673$ | 97 (v=1), 673 (v=1) | 1 |
| 25 | $3 \cdot 11 \cdot 251 \cdot 4051$ | 251 (v=1), 4051 (v=1) | 1 |
| 26 | $5 \cdot 53 \cdot 157 \cdot 1613$ | 53 (v=1), 157 (v=1), 1613 (v=1) | 1 |
| 27 | $3^{4} \cdot 19 \cdot 87211$ | 87211 (v=1) | 1 |
| 28 | $17 \cdot 15790321$ | 15790321 (v=1) | 1 |
| 29 | $3 \cdot 59 \cdot 3033169$ | 59 (v=1), 3033169 (v=1) | 1 |
| 30 | $5^{2} \cdot 13 \cdot 41 \cdot 61 \cdot 1321$ | 61 (v=1), 1321 (v=1) | 1 |
| 31 | $3 \cdot 715827883$ | 715827883 (v=1) | 1 |
| 32 | $641 \cdot 6700417$ | 641 (v=1), 6700417 (v=1) | 1 |
| 33 | $3^{2} \cdot 67 \cdot 683 \cdot 20857$ | 67 (v=1), 20857 (v=1) | 1 |
| 34 | $5 \cdot 137 \cdot 953 \cdot 26317$ | 137 (v=1), 953 (v=1), 26317 (v=1) | 1 |
| 35 | $3 \cdot 11 \cdot 43 \cdot 281 \cdot 86171$ | 281 (v=1), 86171 (v=1) | 1 |
| 36 | $17 \cdot 241 \cdot 433 \cdot 38737$ | 433 (v=1), 38737 (v=1) | 1 |
| 37 | $3 \cdot 1777 \cdot 25781083$ | 1777 (v=1), 25781083 (v=1) | 1 |
| 38 | $5 \cdot 229 \cdot 457 \cdot 525313$ | 229 (v=1), 457 (v=1), 525313 (v=1) | 1 |
| 39 | $3^{2} \cdot 2731 \cdot 22366891$ | 22366891 (v=1) | 1 |
| 40 | $257 \cdot 4278255361$ | 4278255361 (v=1) | 1 |
| 41 | $3 \cdot 83 \cdot 8831418697$ | 83 (v=1), 8831418697 (v=1) | 1 |
| 42 | $5 \cdot 13 \cdot 29 \cdot 113 \cdot 1429 \cdot 14449$ | 1429 (v=1), 14449 (v=1) | 1 |
| 43 | $3 \cdot 2932031007403$ | 2932031007403 (v=1) | 1 |
| 44 | $17 \cdot 353 \cdot 2931542417$ | 353 (v=1), 2931542417 (v=1) | 1 |
| 45 | $3^{3} \cdot 11 \cdot 19 \cdot 331 \cdot 18837001$ | 18837001 (v=1) | 1 |
| 46 | $5 \cdot 277 \cdot 1013 \cdot 1657 \cdot 30269$ | 277 (v=1), 1013 (v=1), 1657 (v=1), 30269 (v=1) | 1 |
| 47 | $3 \cdot 283 \cdot 165768537521$ | 283 (v=1), 165768537521 (v=1) | 1 |
| 48 | $193 \cdot 65537 \cdot 22253377$ | 193 (v=1), 22253377 (v=1) | 1 |
| 49 | $3 \cdot 43 \cdot 4363953127297$ | 4363953127297 (v=1) | 1 |
| 50 | $5^{3} \cdot 41 \cdot 101 \cdot 8101 \cdot 268501$ | 101 (v=1), 8101 (v=1), 268501 (v=1) | 1 |
| 51 | $3^{2} \cdot 307 \cdot 2857 \cdot 6529 \cdot 43691$ | 307 (v=1), 2857 (v=1), 6529 (v=1) | 1 |
| 52 | $17 \cdot 858001 \cdot 308761441$ | 858001 (v=1), 308761441 (v=1) | 1 |
| 53 | $3 \cdot 107 \cdot 28059810762433$ | 107 (v=1), 28059810762433 (v=1) | 1 |
| 54 | $5 \cdot 13 \cdot 37 \cdot 109 \cdot 246241 \cdot 279073$ | 246241 (v=1), 279073 (v=1) | 1 |
| 55 | $3 \cdot 11^{2} \cdot 683 \cdot 2971 \cdot 48912491$ | 2971 (v=1), 48912491 (v=1) | 1 |
| 56 | $257 \cdot 5153 \cdot 54410972897$ | 5153 (v=1), 54410972897 (v=1) | 1 |
| 57 | $3^{2} \cdot 571 \cdot 174763 \cdot 160465489$ | 571 (v=1), 160465489 (v=1) | 1 |
| 58 | $5 \cdot 107367629 \cdot 536903681$ | 107367629 (v=1), 536903681 (v=1) | 1 |
| 59 | $3 \cdot 2833 \cdot 37171 \cdot 1824726041$ | 2833 (v=1), 37171 (v=1), 1824726041 (v=1) | 1 |
| 60 | $17 \cdot 241 \cdot 61681 \cdot 4562284561$ | 4562284561 (v=1) | 1 |

Contrast: squared prime factors of $2^a+1$ do occur for $a\le60$, but
never at a primitive prime. Every occurrence is at a non-primitive
prime: $(a,P)=(3,3),(9,3),(15,3),(21,3),(27,3^4),(33,3),(39,3),(45,3),
(51,3),(57,3)$; $(10,5),(30,5),(50,5^3)$; $(55,11)$. §3 explains why:
those are exactly the LTE-boosted cases, a mechanism unavailable at a
primitive prime.

## 3. When is $v_P(2^a+1)\ge2$? (the Wieferich-type condition)

**Proposition 3.1 (proved).** For primitive $P$
($\operatorname{ord}_P(2)=2a$), the following are equivalent:
(i) $v_P(2^a+1)\ge2$; (ii) $P^2\mid2^a+1$; (iii) $2^a\equiv-1\pmod{P^2}$;
(iv) $\operatorname{ord}_{P^2}(2)=2a=\operatorname{ord}_P(2)$ (the order
does not lift from $P$ to $P^2$).

*Proof.* (i)–(iii) are restatements. For (iv):
$\operatorname{ord}_{P^2}(2)$ is a multiple of
$\operatorname{ord}_P(2)=2a$ (reduce mod $P$). If it equals $2a$, then
$2^a\bmod P^2$ has order $2$ in $(\mathbb Z/P^2)^\times$, which is
cyclic for odd $P$, so it is the unique element $-1$; conversely
$2^a\equiv-1\pmod{P^2}$ gives $\operatorname{ord}_{P^2}(2)=2a$ since
$2^a\not\equiv1\pmod{P^2}$. ∎

This is the exact analogue of a classical Wieferich prime
($2^{p-1}\equiv1\pmod{p^2}$, order not lifting), with the order frozen
at $2a$ instead of $p-1$: a "Wieferich prime at order $2a$".

**Why the usual source of squares is absent (proved).** If
$\ell\mid2^d+1$ with $d\mid a$ and $a/d$ odd, LTE gives (for odd $\ell$,
$\ell\mid2^d+1$, $\ell\nmid2^d$)
$v_\ell(2^a+1)=v_\ell(2^d+1)+v_\ell(a/d)$. So $v_\ell\ge2$ is *forced*
whenever $a/d>1$ contributes — precisely the table's non-primitive
cases: $v_3(2^a+1)=1+v_3(a)$ for odd $a$ (e.g. $a=27$: $v_3=4$);
$v_5=1+v_5(a/2)$ for $a\equiv2\pmod4$ (e.g. $a=50$: $v_5=3$);
$11^2\mid2^{55}+1$ from $55=5\cdot11$. At a primitive prime, $d=a$
necessarily (a proper $d\mid a$ with $2^d\equiv-1\pmod P$ would give
$\operatorname{ord}_P(2)=2d<2a$), so $a/d=1$ and LTE contributes
nothing: $v_P\ge2$ can only come from the exceptional congruence (iii),
not from exponent multiplicity.

**[Speculation — heuristic only.]** Mod $P^2$, $2^a$ is $-1\bmod P$ and
heuristically uniform among the $P$ lifts, so $v_P\ge2$ has
"probability" $\approx1/P$ per incidence. Over the 98 incidences
$\sum1/P\approx1.125$, so observing $0$ has heuristic probability
$\approx e^{-1.125}\approx0.32$ — unremarkable, and no basis for
conjecturing $v_P=1$ always. A primitive $P$ with $v_P\ge2$ beyond the
computed range is neither expected soon nor excluded.

## 4. Strongest statement proved from production at $P$ alone

**Theorem 4.1 (single prime; proved).** Let $P$ be primitive,
$s_0=v_P(2^a+1)$, $F$ the exponent of $P$ in $n$, and
$\mathrm{Pay}(P)=\{j:p_j\ne P,\ w_j=v_P(q_j+1)\ge1\}$. Then:

1. $F=s_0+\sum_{j\in\mathrm{Pay}(P)}w_j\ge s_0\ge1$, and
   $\mathrm{Pay}(P)=\varnothing\iff F=s_0$. In particular, for
   $a\le60$, $a\ne3$: no payer $\Rightarrow F=1$.
2. Every payer satisfies $P^{w_j}\mid q_j+1$, hence
   $q_j\ge P^{w_j}-1\ge P-1\ge2a$; $p_j^{e_j}\equiv-1\pmod P$; and,
   writing $d_j=\operatorname{ord}_P(p_j)$, $d_j$ is even and
   $e_j=(d_j/2)\cdot u$ with $u$ odd. Equivalently there is
   $s_j\mid e_j$ with $e_j/s_j$ odd and $\operatorname{ord}_P(p_j)=2s_j$.
3. Every payer is a non-sink ($(q_j+1)$ has the odd factor $P$), so by
   Zsigmondy (base $p_j$ odd, so the $(2,6)$ exception cannot occur;
   the $e_j=1$ Mersenne case is excluded since $P\mid p_j+1$) its
   component emits a primitive prime $Q_j$ in the support with
   $\operatorname{ord}_{Q_j}(p_j)=2e_j$, $Q_j\equiv1\pmod{2e_j}$,
   $Q_j\ge2e_j+1$. $Q_j=P$ is possible only if
   $\operatorname{ord}_P(p_j)=2e_j$.
4. Counting: $|\mathrm{Pay}(P)|\le F-s_0$, and
   $|\mathrm{Pay}(P)|\le k-1\le a$ (payers are distinct components,
   each with $t_j\ge1$, and $\sum t_i=a+1$). Size:
   $F-s_0=\sum w_j\le\sum_j \log(q_j+1)/\log P$.
   Nothing here lower-bounds $|\mathrm{Pay}(P)|$ or $F-s_0$ above $0$.

*Proof.* (1) is ($\mathrm{Prod}_P$) plus $v_P(P^F+1)=0$ and §2.
(2): $P\mid p_j^{e_j}+1$ gives $p_j^{2e_j}\equiv1$,
$p_j^{e_j}\equiv-1\not\equiv1\pmod P$, so $d_j\nmid e_j$,
$d_j\mid2e_j$; hence $v_2(d_j)=v_2(2e_j)$ and $e_j/(d_j/2)$ is odd.
$P^{w_j}\le q_j+1$ is $P^{w_j}\mid q_j+1$ restated.
(3) is the Zsigmondy primitive-edge lemma for odd components.
(4) is $w_j\ge1$, $t_j\ge1$ bookkeeping. ∎

**Checked on known solutions (computed).** $n=90$ ($a=1$): the
primitive prime is $P=3$, $s_0=1$, $F=2$, and the sole payer is
$5^1$ ($v_3(5+1)=1$): $2=1+1$, a genuine one-payer case whose payer
emits the primitive prime $3$ itself. In $n=60$ ($P=5$), $n=87360$
($a=6$; primitive $13$, also seed $5$), and Wall's fifth ($a=18$;
primitive $37$ and $109$), every primitive $P$ has $F=1=s_0$ and
$\mathrm{Pay}(P)=\varnothing$ (verified by factoring each $q_j+1$).
So both branches of (1) occur in real solutions; neither can be
excluded, and the paid branch in the data costs exactly one payer.

## 5. The payment tree, the product budget, and all seeds

**Payment recursion.** Expanding each payer by the payers of its own
prime gives the reverse dependency graph rooted at $P$. A maximal
chain in a finite graph either reaches a prime whose exponent is
entirely seed-paid ($F_p=v_p(2^a+1)\ge1$, no payers needed) or repeats
a prime, i.e. enters a directed cycle. Cycles are not hypothetical:
in $n=90$, $3^2$ pays $5$ and $5^1$ pays $3$ (each vertex has its
unique outgoing dependency edge in the cycle). Hence the recursion
need not terminate at seeds, there is no well-founded "payment tree"
measure, and payer-of-payer expansion forces no depth, breadth, or
count beyond finiteness of the support. (This is the same cycle that
kills every vertex potential; see
[Route 1 note](erdos-1052-route1-monotone-potential.md).)

**Product budget.** Dividing ($\dagger$) by $2^a\prod q_i$ gives
$\prod_i(1+1/q_i)=T_a:=2^{a+1}/(2^a+1)\uparrow2$,
$\sum_i\log(1+1/q_i)=\log T_a<\log2$. The $P$-component contributes
$1+P^{-F}\le1+\frac1{2a+1}$ and each payer contributes
$1+1/q_j\le1+\frac1{2a}$ — small factors. But *non-payer* components
are unconstrained below except $q\ge3$ (distinct odd prime powers), so
the remaining $\approx\log2$ of log-product can be supplied by a few
small components independent of $a$: already
$(1+\tfrac13)(1+\tfrac15)(1+\tfrac17)(1+\tfrac1{11})\approx1.995$.
The brief's $2a\log2$ count would follow only if **all** components
were $\ge2a$; that stronger hypothesis is actually impossible for
$a\ge4$ — $(a+1)\log(1+\frac1{2a})<\frac{a+1}{2a}\le\tfrac58
<\log\tfrac{32}{17}\le\log T_a$ contradicts $k\le a+1$ — but it is
false in general (component $3^1$ occurs in known solutions and pays
nobody at $P$), so it yields no bound on $a$.

**All seeds (iii).** Let $S$ be the set of prime divisors of $2^a+1$,
$r=\omega(2^a+1)$. Distinct seeds are distinct components, so
$k\ge r$ and $m\ge\prod_{s\in S}s=\operatorname{rad}(2^a+1)$. But
$3^r\le2^a+1$ gives $r\le\log(2^a+1)/\log3<a+1$: the forced seed
components always fit inside the existing budget $k\le a+1$, and
$\operatorname{rad}(2^a+1)\le2^a+1$ lower-bounds $m$ without bounding
it above. Nor can $r$ be forced large: for prime $a$, every prime
divisor of $2^a+1$ is $3$ or primitive ($\equiv1\pmod{2a}$), yet
$a=31$ gives $2^a+1=3\cdot715827883$ ($r=2$) and $a=8,16$ give $r=1$.
So (iii) forces $\omega(2^a+1)$ components — a quantity that is
$\le a$ always and can be as small as $1$ ($a=8,16$) — never a count
exceeding $k\le a+1$.

## 6. Abstract feasibility: these constraints cannot bound $a$ (proved, abstract)

**Abstract model.** Fix $a$. *Abstract data* consist of: distinct odd
prime labels including every seed $s\mid2^a+1$ and a primitive $P$;
an exponent $F_p\ge1$ per label, with $F_s=v_s(2^a+1)$ for seeds and
$F_P=s_0$; nonnegative integers $t_i\ge1$ with $\sum t_i=a+1$;
sizes $q_i\ge3$ (equal to $s^{v_s(2^a+1)}$ for seeds, one helper size
allowed to be a real number $\ge$ its label); abstract payment weights
$w_{P,j}\ge0$ declared (all $0$ below); and the exact product identity
$\prod_i(1+1/q_i)=T_a$. This model keeps exactly: ($\mathrm{Prod}_P$)
with $\mathrm{Pay}(P)=\varnothing$, (i) the $P$-factor bound,
(ii) payer size/count constraints (vacuous), (iii) all seeds present
with $\prod_{s\in S}s^{v_s}=2^a+1$, $k\le a+1$, $\sum t_i=a+1$, and the
log-product budget. It discards: other primes' production rows,
$v_2$/integrality realisation of $q_i+1$ beyond the $t_i$ totals,
Zsigmondy emission for non-payers, and prime-power integrality of the
one adjustable helper size. That is the honest scope: a construction
in this model proves the *listed* constraints do not bound $a$; it is
not a unitary perfect number and does not touch the full system.

**Theorem 6.1.** Abstract data exist for every prime $a=\ell\ge7$
(hence for arbitrarily large $a$).

*Construction.* Let $S$ be the seed set, $r=|S|$. Every $s\in S$,
$s\ne3$, is primitive, so $s\ge2\ell+1$; hence
$3(2\ell+1)^{r-1}\le2^\ell+1$ and
$r\le1+\ell\log2/\log(2\ell+1)\le\ell-3$ for $\ell\ge7$.
Put one component $s^{v_s(2^\ell+1)}$ per seed (their product is
$2^\ell+1$, and $F_P=s_0$, $\mathrm{Pay}(P)=\varnothing$, so
($\mathrm{Prod}_P$) holds exactly). The seed product satisfies
$B_0<T_\ell$: indeed $v_3(2^\ell+1)=1$ ($\ell\ge7$ prime), the other
seed factors are $\le1+\frac1{2\ell+1}$, and a crude estimate gives
$B_0\le\frac43\exp(1/7)<1.54<1.98\le T_\ell$. No other seed label is $5,7,11$
or $13$ ($<\!2\ell+1$, $\ne3$), so take helper labels from
$5,7,11,13,\dots$ with $q=p$, $F=1$: since
$(1+\frac13)\cdot\frac65\cdot\frac87\cdot\frac{12}{11}\cdot
\frac{14}{13}\approx2.15>2>T_\ell$ and the seed product
$B_0=\prod_{s\in S}(1+s^{-v_s})\ge1$ already includes the
$1+\frac13$ factor when $3\in S$ (it is, $\ell$ odd), at most four
helpers at their label size bring the cumulative product to $\ge
T_\ell$; choose the minimal such number $m\le4$, fix the first
$m-1$ helpers, and tune the last helper's real size $q\ge h_m$ so
$(1+1/q)$ closes the product exactly to $T_\ell$ (possible by
continuity: as $q$ runs over $[h_m,\infty)$ the factor runs over
$(1,1+1/h_m]$, and minimality of $m$ puts $T_\ell/(\text{prior
product})$ in that interval). Declare $w_{P,j}=0$ for all $j$
(helpers pay nothing at $P$). Total $k=r+m\le\ell-3+4<\ell+1$, so
$t_i=1$ for all but one component and
$t=a+1-(k-1)\ge1$ for the last gives $\sum t_i=\ell+1$ exactly.
All constraints of the abstract model hold. ∎

**Corollary 6.2.** No upper bound on $a$, and no lower bound on $k$
or on total $t$-budget beyond $k\le a+1$, $\sum t_i=a+1$ themselves,
follows from production at a single primitive prime combined with
(i)–(iii) as stated. Any proof bounding $a$ must use at least one
ingredient outside this list — e.g. production rows at other primes
simultaneously, the congruence/integrality of actual $q_j+1$, or a
global argument (Subbarao–Warren for fixed $a$ uses the largest-prime
divisibility across all rows, not one row). This does not contradict
finiteness for fixed $a$: that theorem bounds $n$ *given* $a$ and does
not bound $a$.

## 7. What is not proved / speculation inventory

- **Proved:** §2 table ($v_P=1$ for all 98 primitive incidences,
  $a\le60$); Prop. 3.1 and the LTE explanation of all squared factors
  in range; Theorem 4.1; both branches realised in known solutions
  (§4); cycle obstruction and the conditional all-components-$\ge2a$
  impossibility for $a\ge4$ (§5); Theorem 6.1/Corollary 6.2 in the
  stated abstract model.
- **[Speculation]** §3's $1/P$ heuristic for $v_P\ge2$ beyond $60$;
  whether any primitive Wieferich-at-order-$2a$ prime exists at all is
  open from this analysis, and §6 gives no evidence about actual
  unitary perfect numbers with large $a$.
- **Not claimed:** a new unconditional inequality bounding $a$ (none
  was found — Corollary 6.2 shows the single-prime route cannot
  produce one from (i)–(iii)); any statement about production rows at
  non-primitive or multiple primes jointly; any weakening of
  Subbarao–Warren.

## 8. Reproducibility

Factorisations/orders/valuations in §2 were computed with SymPy
(`factorint`, `n_order`) and cross-checked by evaluating
$2^a\bmod P^2$ for every primitive incidence (never $P^2-1$);
$\sum_{a\le60}1/P\approx1.125274$ over the 98 incidences. Known-solution
checks in §4–§5 ($n=6,60,90,87360$, Wall's fifth) were recomputed by
factoring each $q_j+1$ and each $2^a+1$. The helper-product constant
in §6, $\frac43\cdot\frac65\cdot\frac87\cdot\frac{12}{11}\cdot
\frac{14}{13}\approx2.148$, and the conditional bound in §5 were
evaluated numerically before being stated.
