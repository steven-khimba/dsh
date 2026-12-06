# Erdős 1052 — Route 1: monotone potential on the dependency graph

**Verdict (proved, not speculative).** Route 1 as stated — a potential
$\Phi(p,e)$ strictly increasing (or strictly decreasing) along *some* outgoing
primitive edge at every non-sink vertex — is impossible for **every** function
$\Phi$ of the vertex $(p,e)$, not merely for the natural families tested below.
The known unitary perfect number $n=90$ already contains a directed 2-cycle
whose two vertices each have out-degree 1 inside the support, so any such
$\Phi$ would have to satisfy $\Phi(5,1)>\Phi(3,2)>\Phi(5,1)$. Wall's fifth
example contains an independent 4-cycle with the same property. This kills
all-edge monotonicity, some-edge (existential) monotonicity, and every
lexicographic refinement whose first component is a function of $(p,e)$.

What survives is a sharp near-miss: $\Phi_0(p,e)=e/(p-1)=e/\varphi(p)$ is
strictly increasing along **every** edge whose source has $e=1$ (proved in
general, §4), and along 14 of the 16 edges of the five known examples. Its
only failures are the two edges sourced at the only vertices with $e>1$ in the
known data, $3^2\to5$ and $5^4\to313$, and those two vertices lie on directed
cycles. The provable residue is structural: every directed cycle, and every
cyclic terminal SCC, must contain a vertex with $e\ge2$; every source SCC
contains a seed prime; and $\sum_i v_2(p_i^{e_i}+1)=a+1$. None of this proves
finiteness. Salvage directions that go beyond these statements are marked
**[Speculation]**.

---

## 1. Setup and the exact splitting of the equation

Let $n=2^a m$, $m$ odd, and suppose $n$ is unitary perfect,
$\sigma^*(n)=2n$, where
$\sigma^*(n)=\prod_{q^f\Vert n}(q^f+1)$.
Write the odd prime factorisation $m=\prod_{i=1}^{r}p_i^{e_i}$ and
$p_i^{e_i}+1=2^{t_i}u_i$ with $u_i$ odd ($t_i=v_2(p_i^{e_i}+1)$).
Separating odd and 2-parts of
$(2^a+1)\prod_i(p_i^{e_i}+1)=2^{a+1}\prod_i p_i^{e_i}$ gives the two exact
identities used throughout:

$$
\text{(O)}\qquad (2^a+1)\prod_{i=1}^{r}u_i=\prod_{i=1}^{r}p_i^{e_i},
\qquad\qquad
\text{(T)}\qquad \sum_{i=1}^{r}t_i=a+1 .
$$

Consequences. (i) Every prime divisor of $2^a+1$ (a *seed* prime) divides
$m$, i.e. is one of the $p_i$. (ii) Every odd prime divisor of every
$p_i^{e_i}+1$ divides $m$, i.e. lies in the support $\{p_1,\dots,p_r\}$.
Define the dependency digraph on vertices $(p_i,e_i)$ with an edge
$i\to j$ iff $p_j\mid p_i^{e_i}+1$ ($p_j$ odd). By (ii) every vertex with
$u_i>1$ has out-degree $\ge1$ inside the graph; a vertex is a **sink**
(out-degree 0) iff $u_i=1$ iff $p_i^{e_i}+1$ is a power of 2.

**Lemma 1.1 (sinks).** A sink is exactly $(p,1)$ with $p$ a Mersenne prime.
*Proof.* If $e$ is even, $p^e+1\equiv2\pmod4$, so $p^e+1=2$ would be forced,
impossible. If $e\ge3$ is odd, $p+1\mid p^e+1$ and
$(p^e+1)/(p+1)=p^{e-1}-p^{e-2}+\dots+1$ is a sum of $e$ odd terms, hence odd
and $>1$, so $p^e+1$ has an odd factor $>1$. Thus $e=1$ and $p+1$ a power
of 2. ∎

**Lemma 1.2 (primitive edge; Zsigmondy).** Every non-sink vertex $(p,e)$
has an outgoing edge to some $q$ in the support with
$\operatorname{ord}_q(p)=2e$, hence $q\equiv1\pmod{2e}$ and $q\ge2e+1$.
*Proof sketch.* For $e=1$, $p$ non-Mersenne, any odd prime $q\mid p+1$ has
$p\equiv-1\pmod q$, so $\operatorname{ord}_q(p)=2$. For $e\ge2$, Zsigmondy's
theorem applied to $p^{2e}-1$ gives a primitive prime divisor $q$
($\operatorname{ord}_q(p)=2e$); the only Zsigmondy exception with base
$>2$ exponent pair is $(p,2e)=(2,6)$, excluded since $p$ is odd, and the
$2e=2$ exception is exactly the Mersenne sink case. From
$\operatorname{ord}_q(p)=2e$ we get $p^e\equiv-1\pmod q$, i.e.
$q\mid p^e+1$, and $2e\mid q-1$ by Fermat. Membership $q\in$ support is (ii).
∎

So the parent objective's claims — seeds lie in the support, sinks are
Mersenne components, and a primitive edge forces some $p_j\ge2e_i+1$ — are
all correct. The obstruction is elsewhere: the graph need not be a DAG.

## 2. The known graphs (computed, not quoted)

Factoring $\sigma^*$ for $6, 60, 90, 87360$ and Wall's fifth number
$146361946186458562560000=2^{18}\cdot3\cdot5^4\cdot7\cdot11\cdot13\cdot19
\cdot37\cdot79\cdot109\cdot157\cdot313$ confirms $\sigma^*(n)=2n$ in each
case and (T): the values of $\sum t_i$ are $2,3,2,7,19$, equal to $a+1$ for
$a=1,2,1,6,18$. All odd prime divisors of all $p^e+1$ and of $2^a+1$ lie in
the support, as (O) requires. Edges (odd part only):

| $n$ | $a$ | seed $2^a+1$ | edges $p^e\to q$ | sinks |
|---|---|---|---|---|
| 6 | 1 | $3$ | — | $3$ |
| 60 | 2 | $5$ | $5\to3$ | $3$ |
| 90 | 1 | $3$ | $3^2\to5$, $5\to3$ (target $3^2$) | none |
| 87360 | 6 | $65=5\cdot13$ | $5\to3$, $13\to7$ | $3,7$ |
| Wall 5th | 18 | $262145=5\cdot13\cdot37\cdot109$ | $5^4\to313$, $313\to157$, $157\to79$, $79\to5$ (target $5^4$), $109\to5$ ($5^4$), $109\to11$, $11\to3$, $37\to19$, $19\to5$ ($5^4$), $13\to7$ | $3,7$ |

The parent brief's descriptions check out: 87360 is a genuine DAG with
sources $5,13$ (both seeds) and sinks $3,7$; 90 is the 2-cycle
$3^2+1=2\cdot5$, $5+1=2\cdot3$; Wall's fifth has the 4-cycle
$5^4\to313\to157\to79\to5^4$ (from $626=2\cdot313$, $314=2\cdot157$,
$158=2\cdot79$, $80=2^4\cdot5$) plus trees feeding it and the sinks.

SCC decomposition of Wall's fifth: one cyclic SCC
$C=\{5^4,313,157,79\}$; all other SCCs are singletons; condensation edges
$109\to C$, $109\to11\to3$, $37\to19\to C$, $13\to7$. Its source SCCs are
$\{109\},\{37\},\{13\}$ — all seed primes.

## 3. The universal obstruction

**Theorem 3.1.** There is no function $\Phi$ from vertices $(p,e)$ to any
totally ordered set such that every non-sink vertex has an outgoing edge
along which $\Phi$ strictly increases; likewise with "decreases".

*Proof.* In $n=90$ the vertices $(3,2)$ and $(5,1)$ are both non-sinks
($u=5$ and $u=3$), and each has exactly one outgoing edge:
$(3,2)\to(5,1)$ and $(5,1)\to(3,2)$. Existential increasing monotonicity
would require $\Phi(5,1)>\Phi(3,2)$ and $\Phi(3,2)>\Phi(5,1)$,
a contradiction; decreasing is symmetric. The same argument applies to
Wall's 4-cycle, where each of $5^4,313,157,79$ has its unique outgoing edge
inside the cycle. ∎

**Corollary 3.2.** All-edge monotonicity in either direction, and every
potential of the forms $e/\varphi(p)$, $(\log p)/e$, $e\log p$, $p$,
$\log p$, $e$, $p^e$, $\alpha\log p+\beta e$, $(\log p)^r e^s$,
$\log\bigl(\text{odd part of }p^e+1\bigr)$, $v_2(p^e+1)$, or any
lexicographic combination of functions of $(p,e)$, fails the existential
Route 1 requirement. The obstruction is the existence of directed cycles
in the true dependency graph, so no cleverer choice within the class
"$\Phi$ depends only on $(p,e)$" can repair it. A potential that also
depends on global data (on $a$, or on the whole component/SCC) is *not*
covered by Theorem 3.1 — but it is also not the Route 1 key lemma as
posed, and on a cycle no vertex-local quantity can increase at every step.

This is the explicit counterexample the brief asked for, in its strongest
form: the failure is not a defect of each candidate but of the class.

## 4. Candidate potentials against all 16 known edges

Each candidate was evaluated on every edge of §2 (16 edges in total).
"$exists$-INC" means: every non-sink vertex in every example has at least
one outgoing edge along which the candidate strictly increases (the Route 1
requirement). By Theorem 3.1 all entries are False; the table shows *how*
each fails and identifies the near-miss.

| Potential $\Phi(p,e)$ | all-edge INC | $\exists$-INC | $\exists$-DEC | Increasing-failures among 16 edges |
|---|---|---|---|---|
| $e$ | No | No | No | 11 (ties on $e{=}1\to e{=}1$, drops $3^2\to5$, $5^4\to313$) |
| $p$ | No | No | No | 13 (e.g. $313\to157$) |
| $\log p$ | No | No | No | 13 |
| $e\log p=\log(p^e)$ | No | No | No | 10 |
| $(\log p)/e$ | No | No | No | 12 |
| $p^e$ | No | No | No | 11 |
| $e/p$ | No | No | No | 2 (only $3^2\to5$, $5^4\to313$) |
| $e/(p-1)=e/\varphi(p)$ | No | No | No | **2 (only $3^2\to5$, $5^4\to313$)** |
| odd part of $p^e+1$ | No | No | No | 10 |
| $v_2(p^e+1)$ | No | No | No | 8 (many ties) |
| $\log p\pm e$ | No | No | No | 10–11 |

Why the two survivors stand out: along an edge out of an $e=1$ vertex,
$q\mid p+1$ with $q$ odd forces $q\le(p+1)/2^{v_2(p+1)}<p$, so
$p$ and $\log p$ *decrease*, while the denominator effect makes
$e/(p-1)$ and $e/p$ *increase* provided the target exponent does not
collapse — see §5. Candidates mixing $\log p$ and $e$ additively or
multiplicatively are dragged both ways by the two cycle edges
$3^2\to5\to3^2$ and by $5^4\to313$ versus $19\to5^4$, and fail immediately.

## 5. The near-miss: $\Phi_0(p,e)=e/(p-1)$

**Proposition 5.1 (proved).** $\Phi_0$ strictly increases along every edge
whose source has $e=1$, in any unitary perfect number.
*Proof.* Let the source be $(p,1)$ and the target $(q,f)$,
$q\mid p+1$, $q$ odd. Then $q$ is an odd divisor of $p+1$, so
$q\le (p+1)/2 < p$, giving $q-1<p-1$. Hence
$\Phi_0(q,f)=f/(q-1)\ge1/(q-1)>1/(p-1)=\Phi_0(p,1)$, using $f\ge1$. ∎

**Corollary 5.2 (proved).** Every directed cycle in the dependency graph,
and (by the same token) every SCC with more than one vertex, contains a
vertex with $e\ge2$. In particular a cyclic SCC is never squarefree.
*Proof.* Around a cycle of $e=1$ vertices $\Phi_0$ would strictly increase
at every step and return to its start. ∎

Both known cycles conform: $\{3^2,5\}$ contains $3^2$; Wall's cycle
contains $5^4$. The two increasing-failures of $\Phi_0$ in §4 are exactly
the edges sourced at those $e>1$ vertices, and in both cases the unique
outgoing edge is the primitive edge of Lemma 1.2 to a large prime with
exponent 1: $\Phi_0$ drops $1\to\tfrac14$ on $3^2\to5$ and
$1\to\tfrac1{312}$ on $5^4\to313$. This is the precise obstruction for the
natural family: Zsigmondy forces the $e>1$ vertex to emit a prime
$q\ge2e+1$ (in the data $q=(p^e+1)/2$, vastly larger), and nothing in the
edge controls the target's exponent $f$; when $f=1$ any potential that
rewards small primes and penalises large exponents must fall there, while
any potential that instead rewards large primes (to climb $5^4\to313$)
falls on the return edges $313\to157\to79$ and on $5\to3^2$. Theorem 3.1
is exactly this tension closed into a cycle.

**Remark (proved).** A vertex $(p,e)$ with $e\ge2$ has $t_i=1$ if $e$ is
even (since $p^e+1\equiv2\pmod4$), and for odd $e$,
$t_i=v_2(p+1)+v_2(e)$ by LTE. So in (T) the $e>1$ vertices forced by
Corollary 5.2 are cheap in 2-adic budget precisely when $e$ is even
($3^2$ and $5^4$ both have $t_i=1$).

## 6. Strongest partial statements actually proved

**P1 (Terminal SCCs).** In the SCC condensation (a DAG), every terminal
SCC is either a sink singleton $\{(p,1)\}$, $p$ Mersenne, or a cyclic SCC,
which by Corollary 5.2 contains a vertex with $e\ge2$. Following outgoing
edges from any vertex therefore ends at a Mersenne sink or enters a cycle
through an $e\ge2$ vertex. ($n=90$ shows the sink alternative can be
absent entirely: it has no sinks.)

**P2 (Source SCCs contain seeds).** Every source SCC of the condensation
contains a prime divisor of $2^a+1$. Hence the number of source SCCs is at
most $\omega(2^a+1)$.
*Proof.* Let $S$ be the vertex set of a source SCC, so no edge enters $S$
from outside. If no $p_i$, $i\in S$, divides $2^a+1$, then taking
$p_i$-adic valuations in (O) gives, for $i\in S$,
$e_i=\sum_{j\in S}v_{p_i}(u_j)$ (outside $j$ contribute $0$, the seed factor
contributes $0$). Thus
$\prod_{i\in S}p_i^{e_i}=\prod_{j\in S}(\text{$S$-part of }u_j)
\le\prod_{j\in S}u_j<\prod_{j\in S}p_j^{e_j}$, since
$u_j\le(p_j^{e_j}+1)/2<p_j^{e_j}$ — contradiction. The count follows since
distinct source SCCs are disjoint. ∎
The same argument shows any predecessor-closed vertex set with no seed
prime is empty. All known examples conform (§2).

**P3 (2-adic budget).** $\sum_i v_2(p_i^{e_i}+1)=a+1$ (identity (T));
consequently $r=\omega(m)\le a+1$, sinks $p=2^t-1$ contribute $t$ each,
even exponents contribute exactly $1$, and odd exponents contribute
$v_2(p+1)+v_2(e)$. Any infinitude proof must therefore let $a\to\infty$
with the number of odd prime components.

**P4 (Exponent–prime coupling).** For every non-sink $(p_i,e_i)$ there is
a support prime $q\ge2e_i+1$ with $q\equiv1\pmod{2e_i}$ (Lemma 1.2). Hence
$e_i\le(P_{\max}-1)/2$ where $P_{\max}$ is the largest support prime, and
the vertex attaining $e_{\max}$ emits an edge to a prime
$\equiv1\pmod{2e_{\max}}$.

**P5 ($\Phi_0$ dynamics).** $\Phi_0=e/(p-1)$ strictly increases along every
$e=1$-sourced edge (Proposition 5.1). Therefore every maximal
$\Phi_0$-increasing run of $e=1$ vertices is finite and can only be
interrupted by reaching a sink or an $e\ge2$ vertex; and every cycle is
"paid for" by at least one $e\ge2$ vertex (Corollary 5.2), which by
Lemma 1.2 simultaneously creates a large primitive prime. This is the
correct weakening of the Route 1 lemma: monotonicity holds *except at*
$e\ge2$ vertices, and $e\ge2$ vertices are exactly where Zsigmondy
produces new large primes. A finiteness proof would need a second,
independent bound showing $e\ge2$ vertices cannot sustain the cycles and
re-entries (in Wall's example $79\to5^4$, $19\to5^4$, $109\to5^4$) that
$\Phi_0$ permits.

## 7. What is *not* proved (and speculation)

- No bound on $r$, on $e_i$, on SCC size, or on the number of cyclic SCCs
  follows from the above. In particular Route 1 cannot prove Erdős 1052
  without an extra ingredient that controls $e\ge2$ vertices or cyclic
  SCCs; Theorem 3.1 shows the ingredient cannot be a vertex potential.
- **[Speculation]** A potential on SCCs of the condensation (e.g. an
  aggregate such as $\max\Phi_0$ or $\sum e_i\log p_i$ over the SCC) is a
  DAG potential and exists abstractly by topological order, but no natural
  closed form was found that provably increases across SCC boundaries:
  cross-SCC edges sourced at $e\ge2$ vertices reproduce the §5 obstruction
  one level up.
- **[Speculation]** The most promising repair is to combine $\Phi_0$ with
  (T): $e\ge2$ vertices in a cycle must "repay" their $\Phi_0$ drop via a
  primitive prime $\ge2e+1$, whose own $e=1$-chain strictly raises
  $\Phi_0$ until it hits a sink or another $e\ge2$ vertex. A bookkeeping
  argument over chains-between-$e\ge2$-vertices, using P3 to bound how
  many even-$e$ vertices a given $a$ affords, might bound the number of
  cyclic SCCs. This was not carried through here and no such bound is
  claimed.
- **[Speculation]** The identity (O) resembles a "unitary" analogue of the
  usual perfect-number abundancy recursion; whether known results on
  odd perfect numbers (e.g. lower bounds on $\omega$) have unitary
  analogues strong enough to close the problem is outside this route.

## 8. Reproducibility

All factorisations, edge lists, SCCs, primitive-divisor orders
($\operatorname{ord}_q(p)=2e$ verified for every non-sink vertex of the
five examples; the set of primitive primes in the data is
$\{3,5,7,11,19,79,157,313\}$ as computed), identities (O)/(T), and the
16-edge potential evaluations in §4 were computed directly with SymPy
(`factorint`, `n_order`) in this session; $n=90$ and Wall's fifth number
are the only counterexamples needed for Theorem 3.1.
