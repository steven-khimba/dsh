# Lean contribution draft (UNCOMPILED — no local Lean toolchain)

Target library: `lefttosolve2/open-math-agents`, module
`FormalConjectures.ErdosProblems.«1052»`, following the idiom of
`reductions/Erdos1052.erdos_1052.R1.lean` (@adammcarter): `n.factorization p`,
`n.primeFactors`, `padicValNat 2 n`, and their proved
`prod_eq_two_mul : ∏ p ∈ n.primeFactors, (1 + p ^ n.factorization p) = 2 * n`.

## Graph-free form of the source-SCC seed theorem

For odd `p ∣ n`, write `u p = oddPart (p ^ n.factorization p + 1)`.
Production identity (their `prod_eq_two_mul` at each prime):
`n.factorization p = (2^a+1).factorization p + ∑ j, (u j).factorization p`
(sum over odd prime factors `j` of `n`, `a = padicValNat 2 n`).

```lean
-- DRAFT, not checked. A nonempty set S of odd prime factors of n that
-- receives no production from outside S contains a divisor of 2^a+1.
theorem exists_seed_of_source_closed {n : ℕ} (hn : Erdos1052.IsUnitaryPerfect n)
    {S : Finset ℕ} (hSne : S.Nonempty)
    (hSsub : ∀ p ∈ S, p ∈ n.primeFactors ∧ p ≠ 2)
    (hclosed : ∀ p ∈ S, ∀ j ∈ n.primeFactors, j ≠ 2 → j ∉ S →
      ((oddPart (j ^ n.factorization j + 1)).factorization p) = 0) :
    ∃ p ∈ S, p ∣ 2 ^ padicValNat 2 n + 1 := by
  sorry -- proof: multiply the production identity over S; the internal
        -- product is ≤ ∏_{j ∈ S} u j < ∏_{j ∈ S} j ^ (n.factorization j)
        -- since u j ≤ (j^e + 1)/2 < j^e; contradiction if no p ∈ S
        -- divides 2^a+1. See NOTES.md "Source-SCC seed theorem".
```

Corollary shape: the number of source SCCs (in the dependency graph on
`n.primeFactors \ {2}` with edges `j → p` iff `(u j).factorization p > 0`)
is at most `(2 ^ padicValNat 2 n + 1).primeFactors.card`.

## Also formalisable from our notes

- `Φ₀` monotonicity: for odd primes `p q` with `q ∣ p + 1` (the `e=1` edge),
  `1/(p-1) < f/(q-1)` for every `f ≥ 1` — a two-line real/rational inequality;
  corollary: a directed cycle in the dependency graph contains a prime with
  `n.factorization p ≥ 2`.
- Log-loss identity: `∑ j, (t j * log 2 - log (1 + (p_j^e_j:ℝ)⁻¹)) = log (2^a+1)`
  where `t j = padicValNat 2 (p_j ^ e_j + 1)`; needs real logs, heavier.

Status: statements only. Building/checking requires the LTS toolchain
(`tools/oma.sh setup` in a clone of open-math-agents); not done here.
