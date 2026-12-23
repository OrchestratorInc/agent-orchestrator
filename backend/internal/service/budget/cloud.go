package budget

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudsuggest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
)

// cloud fills in the plan and the person's idle Cloud workers, from the
// caller's own read or else from the desktop app's last report.
func (s *Service) cloud(req domain.BudgetRequest, in *orchestratorbudget.Readings) {
	in.Cloud = orchestratorbudget.CloudReading{Source: orchestratorbudget.SourceLogin, Problem: req.CloudBillingProblem}
	machinesRead := false
	defer func() {
		if !machinesRead && in.Cloud.Status != orchestratorbudget.CloudNotSignedIn {
			in.Unknown = append(in.Unknown, orchestratorbudget.UnknownCloudMachines)
		}
	}()
	read := req.CloudBilling
	if in.Cloud.Plan = plan(read); in.Cloud.Plan == nil {
		report, reportedAt, ok := s.deps.App.LastReport()
		if !ok {
			in.Cloud.Source, in.Cloud.Status = "", orchestratorbudget.CloudOpenApp
			return
		}
		in.Cloud.Source = orchestratorbudget.SourceApp
		if !report.Signals.SignedIn {
			in.Cloud.Status, in.Cloud.ReadAt = orchestratorbudget.CloudNotSignedIn, &reportedAt
			return
		}
		read = report.Billing
		if in.Cloud.Plan = plan(read); in.Cloud.Plan == nil {
			in.Cloud.Status, in.Cloud.ReadAt = orchestratorbudget.CloudNotReported, &reportedAt
			if entitled := report.Signals.Entitled; entitled == nil || !*entitled {
				in.Cloud.FreeMinutesLeft = report.Signals.FreeCloudMinutesLeft
			}
			return
		}
		if in.At.Sub(reportedAt) > cloudsuggest.ReportFreshFor {
			// The app closed: a machine it listed may have stopped since.
			return
		}
	}
	if !read.MachinesRead || req.ProjectOnly {
		return
	}
	machinesRead = true
	for _, machine := range read.Machines[:min(len(read.Machines), maxMachines)] {
		in.Sessions = append(in.Sessions, orchestratorbudget.SessionReading{
			SessionID: machine.SessionID, Title: machine.Title, Harness: machine.Harness, Kind: string(domain.KindWorker),
			Activity: string(domain.ActivityIdle), LastActiveAt: machine.IdleSince, Holds: orchestratorbudget.HoldsCloudMachine,
		})
	}
}

func plan(read *domain.CloudBilling) *orchestratorbudget.CloudPlan {
	if read == nil || read.ReadAt.IsZero() {
		return nil
	}
	out, err := orchestratorbudget.PlanFromBilling(read.Summary, read.ReadAt)
	if err != nil {
		return nil
	}
	return &out
}
