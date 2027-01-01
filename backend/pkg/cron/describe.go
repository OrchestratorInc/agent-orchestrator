package cron

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Describe says a 5-field cron schedule in words, such as "Every day at 6:30 pm", or returns it unchanged when it is not valid.
func Describe(expr string) string {
	c, err := Parse(expr)
	if err != nil {
		return expr
	}
	minutes, hours, days, weekdays := c.Values()
	months := bitValues(c.month)
	when, isInterval := describeTimes(minutes, hours)
	day, namesMonth := c.describeDays(days, weekdays, months)
	text := day + " at " + when
	switch {
	case isInterval && day == everyDay:
		text = strings.ToUpper(when[:1]) + when[1:]
	case isInterval:
		text = day + ", " + when
	}
	if len(months) < 12 && !namesMonth {
		text += " in " + joinWords(monthNames(months))
	}
	return text
}

const everyDay = "Every day"

// describeTimes says the times of a day: clock times such as "9:00 am and 5:00 pm", or an interval such as "every 15 minutes".
func describeTimes(minutes, hours []int) (text string, isInterval bool) {
	first, last := minutes[0], minutes[len(minutes)-1]
	from, to := hours[0], hours[len(hours)-1]
	hourStep := evenStep(hours)
	span := fmt.Sprintf(" from %s to %s", clockAt(from, first), clockAt(to, last))
	minuteStep := evenStep(minutes)
	if first == 0 && minuteStep > 0 && minuteStep*len(minutes) == 60 && (hourStep == 1 || len(hours) == 1) {
		every := fmt.Sprintf("every %d minutes", minuteStep)
		if minuteStep == 1 {
			every = "every minute"
		}
		if len(hours) == 24 {
			return every, true
		}
		return every + span, true
	}
	past := make([]string, len(minutes))
	for i, m := range minutes {
		past[i] = fmt.Sprintf(":%02d", m)
	}
	switch {
	case len(hours) == 24:
		return "every hour at " + joinWords(past), true
	case len(hours)*len(minutes) < 4 || hourStep == 0 && len(minutes) == 1:
		var times []string
		for _, h := range hours {
			for _, m := range minutes {
				times = append(times, clockAt(h, m))
			}
		}
		return joinWords(times), false
	case len(minutes) == 1 && hourStep == 1:
		return "every hour" + span, true
	case len(minutes) == 1 && from == 0 && hourStep*len(hours) == 24:
		return fmt.Sprintf("every %d hours at %s", hourStep, past[0]), true
	case len(minutes) == 1:
		return fmt.Sprintf("every %d hours%s", hourStep, span), true
	}
	names := make([]string, len(hours))
	for i, h := range hours {
		names[i] = strings.ToLower(time.Date(2000, 1, 1, h, 0, 0, 0, time.UTC).Format("3 pm"))
	}
	return joinWords(past) + " past " + joinWords(names), false
}

// describeDays says which days the schedule names, and whether that already says the months.
func (c Schedule) describeDays(days, weekdays, months []int) (text string, namesMonth bool) {
	allDays, allWeekdays := len(days) == 31, len(weekdays) == 7
	either := !c.domAny && !c.dowAny
	if allDays && allWeekdays || either && (allDays || allWeekdays) {
		return everyDay, false
	}
	week := describeWeekdays(weekdays)
	if allDays {
		return week, false
	}
	if either {
		return "On " + monthDays(days) + " of the month and " + strings.ToLower(week[:1]) + week[1:], false
	}
	if len(months) == 12 {
		return "Monthly on " + monthDays(days), false
	}
	leapDay := months[0] == 2 && days[0] == 29
	if len(months) == 1 && len(days) == 1 && !leapDay {
		return fmt.Sprintf("Yearly on %s %d", time.Month(months[0]), days[0]), true
	}
	return "On " + monthDays(days) + " of " + joinWords(monthNames(months)), true
}

func describeWeekdays(weekdays []int) string {
	names := make([]string, len(weekdays))
	for i, d := range weekdays {
		names[i] = time.Weekday(d).String()
	}
	list := strings.Join(names, ", ")
	switch list {
	case "Monday, Tuesday, Wednesday, Thursday, Friday":
		return "Weekdays"
	case "Sunday, Saturday":
		return "Weekends"
	}
	if len(weekdays) > 2 && evenStep(weekdays) == 1 {
		return "Every " + names[0] + " to " + names[len(names)-1]
	}
	return "Every " + list
}

// monthDays names days of the month, such as "day 1", "days 1 and 15" or "days 1 to 7".
func monthDays(days []int) string {
	if len(days) == 1 {
		return "day " + strconv.Itoa(days[0])
	}
	var runs []string
	for i := 0; i < len(days); {
		end := i
		for end+1 < len(days) && days[end+1] == days[end]+1 {
			end++
		}
		if end-i < 2 {
			end = i
			runs = append(runs, strconv.Itoa(days[i]))
		} else {
			runs = append(runs, fmt.Sprintf("%d to %d", days[i], days[end]))
		}
		i = end + 1
	}
	return "days " + joinWords(runs)
}

func monthNames(months []int) []string {
	names := make([]string, len(months))
	for i, m := range months {
		names[i] = time.Month(m).String()
	}
	return names
}

// evenStep is the gap between values when it is the same throughout, else 0.
func evenStep(values []int) int {
	if len(values) < 2 {
		return 0
	}
	step := values[1] - values[0]
	for i := 2; i < len(values); i++ {
		if values[i]-values[i-1] != step {
			return 0
		}
	}
	return step
}

func joinWords(words []string) string {
	if len(words) < 2 {
		return strings.Join(words, "")
	}
	return strings.Join(words[:len(words)-1], ", ") + " and " + words[len(words)-1]
}

func clockAt(hour, minute int) string {
	return ClockText(time.Date(2000, 1, 1, hour, minute, 0, 0, time.UTC))
}

// ClockText writes a time of day as people read it, such as "6:30 pm".
func ClockText(t time.Time) string {
	return strings.ToLower(t.Format("3:04 pm"))
}
