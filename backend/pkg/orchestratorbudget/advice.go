package orchestratorbudget

import (
	"cmp"
	"slices"
)

var providerHarness = map[string]string{"claude": "claude-code", "codex": "codex", "agy": "agy"}

var adviceOrder = []string{
	AgentLimitReached, CloudLimitReached, AgentLimitNear,
	CloudLimitNear, QuietWorkersAdvice, CreditsUnused,
}

// advise names what matters now. Each entry's options start with what costs
// nothing; one that spends money comes last and needs the person's yes.
func advise(b Budget) []Advice {
	out := []Advice{}
	for _, held := range b.Logins {
		worst := pressing(held.Windows)
		if worst == nil {
			continue
		}
		item := Advice{Code: AgentLimitNear, AccountID: held.AccountID, WindowID: worst.ID, Options: []Option{}}
		if worst.State == WindowReached {
			item.Code = AgentLimitReached
		}
		if slices.ContainsFunc(b.Quiet, func(q Quiet) bool { return q.Harness == providerHarness[held.Provider] }) {
			item.Options = append(item.Options, Option{Code: StopQuietWorkers})
		}
		for _, other := range b.Logins {
			if other.Provider == held.Provider && other.AccountID != held.AccountID && hasRoom(other) {
				item.Options = append(item.Options, Option{Code: UseOtherLogin, AccountID: other.AccountID})
			}
		}
		if worst.ResetsAt != nil {
			item.Options = append(item.Options, Option{Code: WaitForReset, At: worst.ResetsAt})
		}
		out = append(out, item)
	}

	if worst := pressing(b.Cloud.Windows); worst != nil {
		item := Advice{Code: CloudLimitNear, WindowID: worst.ID, Options: []Option{}}
		if worst.State == WindowReached {
			item.Code = CloudLimitReached
		}
		if slices.ContainsFunc(b.Quiet, func(q Quiet) bool { return q.Holds == HoldsCloudMachine }) {
			item.Options = append(item.Options, Option{Code: StopQuietWorkers})
		}
		item.Options = append(item.Options, Option{Code: RunLocally})
		if worst.ResetsAt != nil {
			item.Options = append(item.Options, Option{Code: WaitForReset, At: worst.ResetsAt})
		}
		credits := b.Cloud.CreditMinutesLeft != nil && *b.Cloud.CreditMinutesLeft > 0
		if credits {
			item.Options = append(item.Options, Option{Code: UseCredits, NeedsYes: true})
		}
		item.Options = append(item.Options, Option{Code: ChangePlan, NeedsYes: true})
		out = append(out, item)
		if credits && !*b.Cloud.CreditsPastLimit {
			out = append(out, Advice{Code: CreditsUnused, Options: []Option{{Code: UseCredits, NeedsYes: true}}})
		}
	}

	if len(b.Quiet) > 0 {
		item := Advice{Code: QuietWorkersAdvice, Options: []Option{{Code: StopQuietWorkers}}}
		for _, quiet := range b.Quiet {
			item.SessionIDs = append(item.SessionIDs, quiet.SessionID)
		}
		out = append(out, item)
	}
	slices.SortStableFunc(out, func(a, b Advice) int {
		return cmp.Compare(slices.Index(adviceOrder, a.Code), slices.Index(adviceOrder, b.Code))
	})
	return out
}

// pressing is the window that holds work back longest: the reached one that
// resets last, else the fullest one near its limit. A limit on the whole login
// comes before one model's.
func pressing(windows []Window) *Window {
	var worst *Window
	for i := range windows {
		w := &windows[i]
		if (w.State == WindowReached || w.State == WindowNear) && (worst == nil || morePressing(*w, *worst)) {
			worst = w
		}
	}
	return worst
}

func morePressing(a, b Window) bool {
	if a.State != b.State {
		return a.State == WindowReached
	}
	if (a.Scope == "") != (b.Scope == "") {
		return a.Scope == ""
	}
	if a.State == WindowReached && a.ResetsAt != nil && b.ResetsAt != nil {
		return a.ResetsAt.After(*b.ResetsAt)
	}
	return value(a.UsedPercent) > value(b.UsedPercent)
}

func hasRoom(login Login) bool {
	return login.Status == LoginKnown && !login.Incomplete && len(login.Windows) > 0 &&
		!slices.ContainsFunc(login.Windows, func(w Window) bool { return w.State != WindowOK })
}
