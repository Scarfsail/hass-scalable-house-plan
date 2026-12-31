# Electricity view

The normal plan shows what is on. The electricity view shows the same plan with what **uses power now**: every room is coloured by its watts, with the house's total in the corner, and rooms whose breakers are off are marked. A panel beside the plan lists all rooms, those that use the most first, and the distribution boxes. A tap opens a room, a box or a breaker in its place, and the plan shows where the selected device is connected.

It needs [Helman](https://github.com/Scarfsail/hass-helman) 5.134 or newer with a house power sensor, because the card takes the devices, their power sensors and their breakers from Helman. Without it there is no switch and nothing changes. Helman's devices are read when the page loads, so reload it after changing them.

![Willow Lane in the electricity view](../assets/images/electricity-view.png){ .shot }

*A car is charging in the garage, the kitchen uses more than 300 W, the terrace has its sockets switched off, and the kids' room has no power at all. The Utility room is a dashboard room, so it stays as it is. The panel lists the rooms by their watts, the shared power and the boxes.*

## The switch

One button with two halves, a plan and a bolt, switches between the normal plan and the electricity view. The half of the open view is lit, and a tap anywhere on the button changes the view. On the plan it floats in a corner with the **house's power** beside the bolt; in a room's detail it is at the right end of the header with the **room's power**. The watts are there in the normal view too, and [`show_power`](#options) hides those on the plan.

From a room's detail the switch leads to the plan with that room open in the panel. From the electricity view it always returns to the normal plan, whatever is open, also from the detail of a [dashboard room](../dashboards.md) over the view.

**Back** returns from the electricity view to the normal plan too, also when you came from a room's detail. What you open in the panel adds no step for Back. Only the detail of a dashboard room over the view has a step of its own, and so do its entities. Forward opens the view again, with everything in the panel closed.

The view returns to the normal plan by itself, 2 minutes after the last touch or typed letter by default, so a wall tablet doesn't stay in it. What is open in the panel closes with it. The time doesn't run while Helman's device detail is open, and the view waits while a Home Assistant dialog, or a room of another plan card on the same page, is open over it.

The electricity view has `view=electricity` in the page's address, the normal plan doesn't. So a refresh keeps the open view, and a link such as `/my-dashboard/plan?view=electricity` opens the electricity view when the page loads, with everything in the panel closed. Back from a link leaves the page.

## What the plan shows

The picture is dimmed and the usual elements are hidden. Rooms with [`show_as_dashboard`](../dashboards.md) stay as they are, with their elements and taps.

- **Colour**: yellow from 50 W, orange from 300 W, red from 1000 W by default.
- **Label**: a coloured room's watts, with the icon of the device that uses the most. When the plan itself is narrower than 600 pixels, only rooms from the second limit (orange) have a label.
- **≈** before the watts: more than half of them is Helman's estimate, not a reading.
- **Small box icon**: there is a [distribution box](#distribution-boxes) in the room.

A tap opens the room in the [panel](#the-panel), also a room with `detail_view` or `elements_clickable_on_overview`, and a second tap closes it. The open room has a white outline and keeps its colour and label, the others are faint. Holding does nothing: nothing can be switched from the coloured rooms. A room with `show_as_dashboard` opens its usual detail, controls included, over the view.

### Rooms without power

The marks come from the breakers that Helman knows as room circuits, for lights or for sockets, in every room they serve.

| Mark | Meaning |
| --- | --- |
| Crossed-out bulb | A breaker for the room's lights is off. |
| Crossed-out plug | A breaker for the room's sockets is off. |
| Hatched room, crossed-out bolt | The room has breakers for both, and all of them are off. |

A breaker that Home Assistant can't reach is not taken as off.

### What counts in a room

A room needs an [area](rooms-and-areas.md#linking-a-room-to-an-area). Its power is what the devices Helman counts in that area use, the same as in Helman's own list grouped by areas. A device with others under it, such as a breaker or a smart plug, adds only what it reads beyond them, so no watt counts twice.

**Shared between rooms**, below the rooms in the panel, is what devices that serve two or more areas use without counting in one of them, for example the unmeasured rest of a breaker for the lights of several rooms. It [opens like a room](#shared-between-rooms).

The rooms and the shared power need not add up to the house. Devices without an area, or in an area that is not on the plan, are in neither, and the house's meter also reads what Helman has no device for.

## The panel

The panel is always there in the electricity view, 380 pixels wide at the right of the plan. On a card narrower than 800 pixels it is under the plan, which keeps the top 44% of the card.

The title has the watts of the whole house. Under it are two lists, **Rooms** and [**Distribution boxes**](#distribution-boxes).

The rooms that use at least 1 W are first, the largest on top, then the power [shared between rooms](#shared-between-rooms). The order follows the watts as they change. **Show 6 more rooms** lists the rest: first the rooms without any power, then the others as in the card's configuration. Instead of watts a room whose breakers are all off has "No power". When only some of them are, the room keeps its watts, with the note "A breaker for lights is off", "A breaker for sockets is off" or both. A room without an area has no watts.

### Opening a row

**Tap a row** to select it and open what is in it, right in its place, so the rest of the house stays in the list:

| Row | What it opens |
| --- | --- |
| A room, or Shared between rooms | Everything in it at once: breakers, plugs and devices. |
| A distribution box | Its breakers and the other devices directly in it. |
| A breaker or a plug in a box | Everything under it. |

**A second tap** goes one level up: from a device to its plug or breaker, from there to the room or the box, and on the room or the box it closes it. One thing is selected in the whole panel, so opening another room or box closes the first one. A blue frame is around what is open, and another one around the selected breaker or plug with everything under it.

**A tap on the plan** opens the same room in the list, and the list scrolls to it. A room that isn't listed, because it uses nothing, joins the list while it is open. An open room also stays listed when it stops using power, for example after you switched its only device off. Only a room with `show_as_dashboard` opens its usual detail on the plan, and in its place from the list.

A tap on the **round icon** of a device or a breaker selects it and opens its detail in Helman, or Home Assistant's more-info for a device that Helman doesn't know. None of the taps in the lists switches anything.

**The short line under the watts** is the row's share of the house's power now, in the colours of the rooms; it is yellow below the first limit too. The grey track stands for the whole house and is equally long in every row, so you can compare them at a glance. It is a plain share, so a charging car makes the others small, and one under 3% is only a dot. There is no line below 1 W or while the house's power is not known.

![The electricity view on a phone](../assets/images/electricity-phone.png){ .shot width="320" }

### The house mode

The title has a button with Helman's current house mode. Tap it for a menu with all modes; a tap in the menu switches the mode at once, without a confirmation. The button changes when Helman reports the new mode. It is the only thing in the panel that switches anything.

The icons and colours of the modes come from Helman; a version that doesn't provide them has only the names. There is no button with fewer than two modes, or while the current mode is not known.

### A room

![The living room in the electricity view](../assets/images/electricity-room.png){ .shot }

*The TV is selected: it hangs on a smart plug, on the living room's breaker for sockets. The plan draws its way from the backed-up box in the Utility room.*

An open room has the devices that serve its area and those whose element is placed in it, with the breakers and plugs above them. On each level the row with the most watts is first.

- **Breakers**: "4 rooms" is how many rooms one serves, and **Own breaker** is one appliance alone on its breaker.
- **Under a breaker** are only its devices in this room. The others are in their rooms, and all of them under the breaker in its [box](#distribution-boxes).
- **Other things** is what a breaker or a plug reads beyond its devices. It is listed only when it counts in this room.
- **On the plan, but not in Helman**, at the end: lights, switches, fans, climate and media players placed in the room that Helman has no device for.

A room doesn't say which box feeds a breaker. Select the breaker, and the plan draws the way from it.

Breakers and devices with others under them show **this room's part**, with the whole under it: a breaker for the lights of four rooms has "≈ 12 W" and "of 61 W". The line under the watts has both too, the part in colour and the whole in grey, or only the grey one when nothing is used here. "of …" is left out when the part is not below the whole or both read the same. Any other device shows its own reading, also when it counts in another room. A room without an area has no parts, only the whole.

**The small number on an icon** says how many rows are directly under a row, so that you see it before you tap. "Other things" is one of them, so the number can change by one when that reaches 1 W or drops below it. In a room only the rows listed there count: the breaker for lights with four lamps has 5 in its box, and 2 in the living room with two of them. The numbers of the rooms are counted once: after a change in Helman or in Home Assistant's areas they may need a page reload.

The colours mean the same for breakers and for every other device, and each says one thing:

- **The icon** says whether it is on, as in Home Assistant: orange is on or open, grey is off, closed, without power or not reachable. A device without a switch, such as a fridge, is orange also at 0 W, because nothing is switched off.
- **The watts** say whether it uses power: green from 1 W, white (dark in a light theme) for nothing. A charger that is switched off but still draws 5 W has a grey icon and green watts. The watts of rooms, of the shared power and of boxes are green from 1 W too.
- **The line that leads to a row** has the colour of its watts, dashed when it is off or has no power.

| Row | Icon | Meaning |
| --- | --- | --- |
| **27 W**, green | Orange, grey when its switch is off | Uses power, from 1 W. With "≈" it is Helman's estimate. Without a reading of its own it is the sum of what is under it. |
| **0 W**, white | Orange, grey for a closed cover | Uses nothing now, for example a plug that is on with nothing running, or a closed gate. With "of …" under it, none of its power is known to be used in this room. |
| **On**, white | Orange | Switched on, with no reading. |
| **Off**, grey | Grey | Switched off. |
| **—**, grey | Grey, orange for an open cover | There is no reading. |
| **?**, grey | Grey | Home Assistant can't reach it. |
| **Off**, red | Grey | A breaker, or a plug with devices under it, that cuts their power. |
| **No power**, red | Grey | Something above it is off. |

"Off in Night mode" under the name means that Helman's current house mode switches the device off.

### Shared between rooms

It opens from its row under the rooms and shows where the power that [counts in no single room](#what-counts-in-a-room) goes: the breakers and devices it comes from, the largest part first.

Breakers and plugs show the shared part with the whole under it: the breaker for lights has "18 W" and "of 61 W". Devices that count in a room of their own are in that room, not here. Under a name are at most two of the rooms the device serves and the number of the others.

The plan marks nothing until you select a device, and then shows its [way](#the-way-on-the-plan) with no room muted.

### Distribution boxes

![A distribution box and everything it powers](../assets/images/electricity-boxes.png){ .shot }

*The backed-up box in the Utility room is selected. The violet arrow leads to the box in the garage, which it feeds.*

Under the rooms are all distribution boxes. Tap one to list its breakers and other devices with their rooms: breakers for lights first, then those for sockets, then the rest. "Fed by" names the box above it, and a battery marks one that is backed up.

![A breaker opened in its distribution box](../assets/images/electricity-open-breaker.png){ .shot }

*The breaker for lights is open in the box, and one of its lamps is selected.*

**Tap a breaker or a plug** in the box to list everything under it, in all rooms. One breaker in the box is open at a time, and the panel scrolls to show the opened rows.

**Other things** has the room it counts in under the name, or nothing when Helman can't tell the room.

A box counts what **its own breakers and devices** use, not the boxes it feeds, so no watt is in two boxes: the 7.4 kW of the box in the garage are not in the 1.0 kW of the one that feeds it. The line under the watts is the box's share of the house's power. "—" means that nothing in the box has a reading. Everything in a box is shown whole, never only a room's part.

**"Not reachable. It may be switched off"** means that Home Assistant reaches none of the box's breakers and nothing in it uses power. The box may have been switched off by hand, or the network may be down: from Home Assistant both look the same.

### Search

![The rooms, breakers and devices found by a name](../assets/images/electricity-search.png){ .shot }

*"kitchen" finds the room, its breaker for sockets, and the ceiling light under the breaker for lights.*

The magnifier after the title finds a room, a box, a breaker or a device by its name in the whole house, so you don't need to know its room or its breaker. While you search, the title and the watts are one small line above the field, and the house mode is hidden. The cross in the field or Esc closes the search and brings the normal lists back.

A name matches when it contains **every word** you type, in any order, whatever the case and accents: "obyv svet" finds "Světlo obývák". Only when nothing matches so, names with a small typo are found: one letter in a word of 4 to 7 letters, two in a longer one. Only names are searched, not the notes under them, the rooms of a device or entity IDs. "Other things" and devices that Helman doesn't know are never found.

The result has up to two parts, with the matching letters marked:

- **Rooms** with a matching name, also those that use nothing now. A tap opens the room right in the result, with everything in it, by the same rules as in the normal list.
- **Distribution boxes** with a matching name or with matching breakers and devices. Every match is under its box and breaker. The rows that don't match are left out, but the number on an icon still counts them. A tap selects a row and lists more: the rows directly in a box, or everything under a breaker or a plug. A second tap unselects it and leaves only the matches.

When you change the text, an open room stays open while its own name matches, and a device selected in it stays selected there. Once the room stops matching, a device selected in it that matches by its own name moves to the result under its box. Any other selected row stays only if it still matches by its own name.

When you close the search, what is open stays open in the normal lists. Only a device in no box, which they don't have there, is unselected. A tap on a room on the plan ends the search and opens the room in the normal list.

## The way on the plan

![What the breaker for lights powers](../assets/images/electricity-breaker.png){ .shot }

*The breaker for lights is selected in the living room. It serves three more rooms, which are muted.*

A device, a breaker or a box [selected](#opening-a-row) in the panel shows its way on the plan at once. A room has none, it is only outlined.

- **Blue lines** lead from the distribution box to every room the selected thing serves, and for a box also to the rooms of the boxes below it. The arrow is at the end that gets the power.
- **Violet lines** lead from a box to a box it feeds.
- **Moving pulses** mean that at least 1 W goes that way, and they are faster with more power. When it isn't known which of the rooms uses the power, the lines to all of them move; for a box that is decided for each of its breakers on its own. With reduced motion set in the system the lines stay still.
- **The device's icon** is where its element is in the room, or in the middle of a room without one. It is orange or grey as in its row. A [door or gate](../elements/door-window.md) is found by its `control_entity` too. Devices in a [group](../elements/group.md) or an [info box](../elements/info-box.md) have no place of their own. Devices that serve several rooms have no icon. A box too close to the icon is drawn beside it.
- **Selected in a room** that it serves, the other rooms it serves are muted: a fainter fill, thinner arrows and faint pulses. When it doesn't serve that room, or is selected in a box, nothing is muted.
- **Rooms it doesn't serve** are faint.

A box that is not on the plan is left out: the lines start at the nearest box above it that is, and without one the rooms are only marked. So are devices that Helman doesn't know.

## Options

Set them in the **Electricity view** section of the [visual editor](../getting-started/visual-editor.md), or in YAML:

```yaml
type: custom:scalable-house-plan
electricity_view:
  position: bottom_right
  offset_x: "2%"
  offset_y: "3%"
  show_power: true
  return_after: 2
  limits: [50, 300, 1000]
```

| Option | Default | Meaning |
| --- | --- | --- |
| `position` | `bottom_right` | The corner of the plan with the switch: `top_left`, `top_right`, `bottom_left` or `bottom_right`. `hidden` removes the switch, also from the rooms, and with it the whole view. |
| `offset_x` | `"2%"` | Distance from the side. As in [element positions](positioning.md#where-an-element-sits), a number is picture pixels, so it scales with the plan, and a string with `%` is a share of the plan's width. A negative or other value is ignored. Use the offsets to keep the switch clear of something on your plan. |
| `offset_y` | `"3%"` | Distance from the top or bottom, in the same way: picture pixels, or `%` of the plan's height. |
| `show_power` | `true` | The house's watts in the switch on the plan. The header of a room keeps the room's watts. |
| `return_after` | `2` | Minutes after the last touch or typed letter before the normal plan returns. `0` never returns. It is off while you edit the dashboard. |
| `limits` | `[50, 300, 1000]` | The watts from which a room is yellow, orange and red. |
