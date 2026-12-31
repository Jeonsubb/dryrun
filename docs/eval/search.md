# What if no agent has the right idea?

Generated 2026-12-31T11:03:46.756Z by `npm run eval:fidelity -- --search --seeds 8`. Raw rows: [search.json](search.json).

The agents are left out altogether. In 23 incidents with 8 random seeds each the rehearsal gets no plan and has to search: every step the catalog allows, alone and in combinations. As in the [fidelity experiment](fidelity.md) the copy is wrong on purpose, and the plan it picks is applied to the real environment and judged there ten minutes later.

| Copy is off by up to | Fixed by the first change | Goes around the cause | Wrong change made | No change, human called | Copies (median) |
| --- | --- | --- | --- | --- | --- |
| 0% | 100.0% | 26.1% | 0.0% | 0.0% | 46 |
| 10% | 100.0% | 26.1% | 0.0% | 0.0% | 46 |
| 20% | 98.9% | 26.1% | 0.0% | 1.1% | 46 |
| 30% | 92.9% | 23.9% | 1.6% | 5.4% | 46 |
| 40% | 89.7% | 23.9% | 2.2% | 8.2% | 47 |
| 50% | 90.8% | 26.6% | 3.3% | 6.0% | 50 |

"Goes around the cause" is the part of the fixed incidents in which the plan leaves something broken behind, such as a payment provider that still rejects the key, or is a stopgap.

This store has about 37 possible steps and a copy of it takes 4 ms. That is why searching works at all. With real processes a copy takes seconds to minutes, and a real catalog is longer. There the agents decide what is worth a copy, and only they can say why a plan works. So the search comes last, and in supervised mode a person has to agree to what it finds.
