package perplexity

import (
	"encoding/json"
	"testing"
)

func TestParseUsage(t *testing.T) {
	for name, tc := range map[string]struct {
		output string
		text   string
		want   string
	}{
		// Format of a live organization seat on 2026.12.26; the amounts are made up.
		"organization seat without credits": {
			output: `{"balance":{"kind":"seat","seat_used":0.0,"seat_total":0.0,"pool_used":1200.0,"pool_depleted":false,"pool_cap":null},"included":null,"usage_url":"https://www.perplexity.ai/account/usage"}`,
			text: "- Perplexity for Engineering: 41,250.40 credits used, 100,000.00 credits total\n" +
				"- This seat: 0.00 credits used of 0.00 credits; spent, so usage now comes from your organization's pool\n" +
				"- Organization pool: 1,200.00 credits used; no per-member limit\n" +
				"- Usage and billing: https://www.perplexity.ai/account/usage\n",
			want: `{"bonus":{"used":41250.4,"total":100000},"seat":{"used":0,"total":0},"pool":{"used":1200}}`,
		},
		"capped and depleted pool": {
			output: `{"balance":{"kind":"seat","seat_used":500,"seat_total":500,"pool_used":40,"pool_depleted":true,"pool_cap":1000},"included":null}`,
			want:   `{"seat":{"used":500,"total":500},"pool":{"used":40,"cap":1000,"depleted":true}}`,
		},
		// Shapes published in perplexityai/perplexity issues 4 and 7.
		"weekly usage spent": {
			output: `{"balance":{"kind":"credits","credits":0.0,"pool_depleted":false},"included":{"kind":"weekly","percent_used":100,"percent_left":0,"resets_at":"2026-12-27T14:52:31.780000Z"}}`,
			text:   "Included weekly usage: 0% left (resets Dec 27, 2:52 PM)\nPerplexity for Engineering: 29,884.53 credits used, 105,000.00 credits total\nBalance: 0.00 credits\n",
			want:   `{"included":[{"kind":"weekly","usedPercent":100,"resetsAt":"2026-12-27T14:52:31.78Z"}],"bonus":{"used":29884.53,"total":105000},"credits":0}`,
		},
		"weekly usage not started": {
			output: `{"balance":{"kind":"credits","credits":12.5},"included":{"kind":"weekly","percent_used":0,"percent_left":100,"resets_at":null}}`,
			want:   `{"included":[{"kind":"weekly","usedPercent":0}],"credits":12.5}`,
		},
		"separate mode allowances": {
			output: `{"balance":{"kind":"credits","credits":1},"included":{"kind":"weekly","percent_used":40,"instant":{"percent_used":10},"higher_modes":{"percent_used":70}}}`,
			want:   `{"included":[{"kind":"weekly","usedPercent":40},{"kind":"instant","usedPercent":10},{"kind":"higher_modes","usedPercent":70}],"credits":1}`,
		},
		"credits without included usage": {
			output: `{"balance":{"kind":"credits","credits":-200.25,"pool_depleted":false},"included":null}`,
			want:   `{"credits":-200.25}`,
		},
		"included usage could not be read": {
			output: `{"balance":{"kind":"credits","credits":3},"included":null,"included_error":"timed out"}`,
			want:   `{"includedUnavailable":true,"credits":3}`,
		},
		"unknown balance":             {output: `{"balance":{"kind":"turns","turns":3},"included":null}`, want: `null`},
		"balance without its amounts": {output: `{"balance":{"kind":"seat","pool_used":3},"included":null}`, want: `null`},
		"unknown included period":     {output: `{"balance":{"kind":"credits","credits":3},"included":{"kind":"monthly","percent_used":5}}`, want: `null`},
		"reworded bonus": {
			output: `{"balance":{"kind":"credits","credits":3},"included":null}`,
			text:   "Perplexity for Engineering: 5% used\n",
			want:   `null`,
		},
		"renamed bonus": {
			output: `{"balance":{"kind":"credits","credits":0},"included":null}`,
			text:   "Perplexity for Builders: 5.00 credits used, 10.00 credits total\nBalance: 0.00 credits\n",
			want:   `null`,
		},
		"balance could not be read": {
			output: `{"balance":null,"included":{"kind":"weekly","percent_used":5}}`,
			text:   "Included weekly usage: 95% left\nBalance: couldn't be read. timed out\n",
			want:   `null`,
		},
		"weekly usage only in the text": {
			output: `{"balance":{"kind":"credits","credits":0},"included":null}`,
			text:   "Included weekly usage: 95% left\nBalance: 0.00 credits\n",
			want:   `null`,
		},
		"weekly usage read only by the text": {
			output: `{"balance":{"kind":"credits","credits":3},"included":null,"included_error":"timed out"}`,
			text:   "Included weekly usage: 95% left\nBalance: 3.00 credits\n",
			want:   `null`,
		},
		"weekly usage read by neither": {
			output: `{"balance":{"kind":"credits","credits":3},"included":null,"included_error":"timed out"}`,
			text:   "Included weekly usage: couldn't be read. timed out\nBalance: 3.00 credits\n",
			want:   `{"includedUnavailable":true,"credits":3}`,
		},
		"mode allowance only in the text": {
			output: `{"balance":{"kind":"credits","credits":0},"included":{"kind":"weekly","percent_used":5}}`,
			text:   "Included weekly usage: 95% left\nIncluded weekly usage (higher modes): 10% left\nBalance: 0.00 credits\n",
			want:   `null`,
		},
		"seat without its pool": {output: `{"balance":{"kind":"seat","seat_used":1,"seat_total":5},"included":null}`, want: `null`},
		"nothing reported":      {output: `{"balance":null,"included":null}`, want: `null`},
		"not JSON":              {output: `usage`, want: `null`},
		"no output":             {want: `null`},
	} {
		t.Run(name, func(t *testing.T) {
			got, err := json.Marshal(parseUsage([]byte(tc.output), usageLines([]byte(tc.text))))
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.want {
				t.Fatalf("usage = %s\nwant    %s", got, tc.want)
			}
		})
	}
}
