# How wrong can the copy be?

Generated 2026-12-25T18:15:03.860Z by `npm run eval:fidelity -- --seeds 8`. Raw rows: [fidelity.json](fidelity.json).

No model takes part. For each of 23 incidents (8 random seeds each, 184 trials per line) the planner is replaced by a shuffled list of 10 candidate actions, the right ones hidden among wrong ones. The copy is wrong on purpose: traffic, the capacity of every service, the database and the payment providers are each off by a random amount up to the number in the first column. The plan picked on that copy is applied to the real environment and judged there ten minutes later.

| Copy is off by up to | Copies per plan | Fixed by the first change | Wrong change made | No change, human called |
| --- | --- | --- | --- | --- |
| 0% | 1 | 100.0% | 0.0% | 0.0% |
| 0% | 5 | 100.0% | 0.0% | 0.0% |
| 10% | 1 | 100.0% | 0.0% | 0.0% |
| 10% | 5 | 100.0% | 0.0% | 0.0% |
| 20% | 1 | 97.8% | 1.1% | 1.1% |
| 20% | 5 | 98.9% | 0.0% | 1.1% |
| 30% | 1 | 93.5% | 2.7% | 3.8% |
| 30% | 5 | 94.6% | 1.6% | 3.8% |
| 40% | 1 | 82.1% | 3.8% | 14.1% |
| 40% | 5 | 83.7% | 2.2% | 14.1% |
| 50% | 1 | 72.3% | 4.3% | 23.4% |
| 50% | 5 | 72.8% | 3.8% | 23.4% |

Picking one of the 10 candidates at random fixes the incident 7.6% of the time (140 of 1840).

"Copies per plan" is 1 when a plan only has to work on the copy as it is, and 5 when it also has to work on four copies whose traffic, service speed or database and payment speed is moved by another 15%.

What this does not show: how large the error of a copy of your system would be, or what happens when the copy lacks the cause altogether. The second case is what verification and undo are for.
