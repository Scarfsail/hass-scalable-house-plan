# Electricity view

The normal plan shows what is on. The electricity view shows the same plan with what **uses power now**: every room is coloured by its watts, with the house's total in the corner, and rooms whose breakers are off are marked. A panel beside the plan lists the rooms, the house's consumers and the distribution boxes, and [switches](#toggles-or-watts) breakers and devices on and off. A tap opens a room, a box or a breaker in its place, and the plan shows where the selected device is connected.

It needs [Helman](https://github.com/Scarfsail/hass-helman) 5.134 or newer with a house power sensor, because the card takes the devices, their power sensors and their breakers from Helman. Without it there is no switch and nothing changes. Helman's devices are read when the page loads, so reload it after changing them.

[Unmeasured power](#what-counts-in-a-room) needs the Helman release with [Scarfsail/hass-helman#940](https://github.com/Scarfsail/hass-helman/issues/940). With an older one the lists with watts have no "Other things" under a breaker and no "Not explained by any device" among the consumers, and the watts of "Other things" are missing from the rooms and boxes.

![Willow Lane in the electricity view](../assets/images/electricity-view.png){ .shot }

*A car is charging in the garage, the kitchen uses more than 300 W, the terrace has its sockets switched off, and the kids' room has no power at all. The Utility room is a dashboard room, so it stays as it is. The panel shows that most of the power comes from the grid, and lists the rooms and the consumers by name. Of the consumers, those that can be switched have a toggle.*

## The switch

One button with two halves, a plan and a bolt, switches between the normal plan and the electricity view. The half of the open view is lit, and a tap anywhere on the button changes the view. On the plan it floats in a corner with the **house's power** beside the bolt; in a room's detail it is at the right end of the header with the **room's power**. The watts are there in the normal view too, and [`show_power`](#options) hides those on the plan.

From a room's detail the switch leads to the plan with that room open in the panel. From the electricity view it always returns to the normal plan, whatever is open, also from the detail of a [dashboard room](../dashboards.md) over the view.

**Back** returns from the electricity view to the normal plan too, also when you came from a room's detail. The rooms, consumers, boxes and breakers that you open in the lists add no step for Back. The detail of a dashboard room over the view has a step of its own, so do its entities, and [Helman's detail](#the-house-and-its-sources) has its own steps. Forward opens the view again, with everything in the panel closed.

The view returns to the normal plan by itself, 2 minutes after the last touch or typed letter by default, so a wall tablet doesn't stay in it. What is open in the panel closes with it; the panel's size, the folded lists and the choice of toggles or watts stay. The time doesn't run while Helman's detail is open, and the view waits while a Home Assistant dialog, or a room of another plan card on the same page, is open over it.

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

A room needs an [area](rooms-and-areas.md#linking-a-room-to-an-area). Its power is what the devices Helman counts in that area use. A device with others under it, such as a breaker or a smart plug, adds only its **unmeasured power**: what it uses beyond them, as Helman has it. A breaker with **All devices on this circuit are in Helman** turned on in Helman has none.

What is under a breaker need not add up to its own reading. It can differ by a watt, because Helman rounds to whole watts, for a moment, because Helman smooths the unmeasured power, and by more while a sensor is unavailable, because that counts as 0.

**Shared between rooms**, below the rooms in the panel, is what devices that serve two or more areas use without counting in one of them, for example the unmeasured power of a breaker for the lights of several rooms. It [opens like a room](#shared-between-rooms).

The rooms and the shared power need not add up to the house. Devices without an area, or in an area that is not on the plan, are in neither, and the house's meter also reads what Helman has no device for.

## The panel

The panel is always there in the electricity view: at the right of the plan, and on a card narrower than 800 pixels under it. Its header has [the house and its sources](#the-house-and-its-sources), the [search](#search), the [house mode](#the-house-mode) and the switch between [toggles and watts](#toggles-or-watts), with the watts of the whole house. Under it are three lists: [**Rooms**](#the-rooms), [**Consumers**](#consumers) and [**Distribution boxes**](#distribution-boxes).

- **Beside the plan** the lists are below each other. A tap on the title of a list folds or unfolds it, and folding unselects what is selected in it. The title of the list you scroll through stays at the top.
- **Under the plan** each list has a tab, and Rooms is open at first. Another tab unselects what is selected. A tap on the tab that is already open scrolls back to the top.

The header scrolls away with the lists, so that they can use the whole panel. Only while you search it stays, with the field. The list with the selected row is always open, also after you turn a phone or a tablet.

![The electricity view on a phone](../assets/images/electricity-phone.png){ .shot width="320" }

*On a phone the lists are tabs under the plan. The breaker for the kids' room is off, so its toggle has a red outline.*

### Toggles or watts

The right side of the rows has either toggles, to switch what you have found, or watts, to see what uses power. The two-part button at the right of the header changes all lists: a toggle icon, and the house's watts, or a bolt while they are not known. The half of what you see is lit, and a tap anywhere on the button shows the other one. Toggles are there at first, and [each browser remembers](#the-size-of-the-panel) the choice. In a narrow panel the button can be on a second line of the header.

**With toggles** every breaker and device with a switch, a light or another control that turns on and off has a toggle.

- **A tap switches at once, also a breaker, without a confirmation.** It doesn't select the row. A breaker cuts everything under it, so mind what hangs on it, for example a fridge or the network.
- **The toggle moves at once** and returns when the device doesn't report the new state within 2 seconds after the command, or as soon as the command fails.
- **Orange** is on, grey is off. **A red outline** is off and cuts power: a breaker, or a plug with devices under it.
- **No power** is there instead of a toggle when something above the device is off, and in a room whose breakers are all off. Turn on what has the red outline above it. **?** means that Home Assistant can't reach the device.
- **A gate or an awning** that has only a cover shows its state as a word. So does a climate or a media player that can't be turned on and off. The controls are in the detail of each, behind the round icon.
- **Everything else** has nothing on the right: a device without a control, the shared power, the boxes, and a room that has power.

With toggles the lists are never shortened and are sorted by name, so no toggle moves under your finger and what you switch off stays in its place. "Other things" and "Not explained by any device" are left out, because they come and go with the power.

![The electricity view with watts](../assets/images/electricity-watts.png){ .shot }

*The same house with watts: the rooms and the consumers that use the most are first, the others are behind "Show more".*

**With watts** the rows have what the devices use, and the lists are short, with the largest consumer first.

### The house and its sources

With Helman 5.139 or newer the header shows where the power comes from. Both parts are Helman's own and show the same as its detail of the house.

- **The house icon** has the colour of the source that gives the house the most now, with a halo that is larger and brighter with more power. A tap opens Helman's detail of the house.
- **The three pills** under it are solar, battery and grid. Each has its watts and its share of what the house uses; a narrow panel leaves out the percentages. A pill is faint when nothing comes from that source. A tap opens Helman's detail of the source. [`show_sources`](#options) hides the pills.

Closing Helman's detail returns to the panel as it was. The detail has its own steps for Back: after a move from the house to the battery, Back shows the house again, and the next Back returns to the panel. While you search, the icon and the pills give way to the field.

An older Helman has neither of them, and the header has the title "The house" instead of the icon.

### The size of the panel

**Drag the line between the plan and the panel** by its grip: sideways beside the plan, up and down under it. The plan fits itself into the rest. A double-tap on the line returns to the size from the [options](#options). With the keyboard, focus the line and use the arrow keys.

Beside the plan the panel can have from 300 pixels to 65% of the card's width, under it from 25% to 85% of the card's height, but at least 160 pixels.

The size, the folded lists and the choice of toggles or watts are remembered in the browser of each device, for all plan cards in it. So a wall tablet can have a wide panel with watts and a phone a low one with toggles. A smaller window only makes the panel smaller for the time being.

### The rooms

The list has the rooms in which Helman has something: a device that serves the room's area or has its element placed in the room, or a distribution box. A room that exists only on the plan, for example for an info panel, would be an empty row, so it is left out, also when it has devices that Helman doesn't know. What is switched off, without power or not reachable still counts, so no room leaves the list because of its state.

With toggles the rooms are listed by name, then the power [shared between rooms](#shared-between-rooms). With watts the rooms that use at least 1 W are first, the largest on top, then the shared power. The order follows the watts as they change, and **Show 3 more rooms** lists the rest of them: first the rooms without any power, then the others as in the card's configuration.

A room whose breakers are all off has "No power". When only some of them are, it has the note "A breaker for lights is off", "A breaker for sockets is off" or both. A room without an area has no watts.

### Opening a row

**Tap a row** to select it and open what is in it, right in its place, so the rest of the house stays in the list:

| Row | What it opens |
| --- | --- |
| A room, or Shared between rooms | Everything in it at once: breakers, plugs and devices. |
| A distribution box | Its breakers and the other devices directly in it. |
| A breaker or a plug in a box | Everything under it. |
| A consumer | Everything under it, when it is a breaker or a plug. |

**A second tap** goes one level up: from a device to its plug or breaker, from there to the room or the box, and on the outermost row it closes it. One thing is selected in the whole panel, so opening another row closes the first one. A blue frame is around what is open, and another one around the selected breaker or plug with everything under it.

**A tap on the plan** opens the same room in the list, and the list scrolls to it. When the rooms are folded, or another tab is open, it opens them too. A room that isn't listed joins the list while it is open: one in which Helman has nothing, and with watts also one that uses nothing. With watts an open room stays listed when it stops using power. Only a room with `show_as_dashboard` opens its usual detail on the plan, and in its place from the list.

A tap on the **round icon** of a device or a breaker selects it and opens its detail in Helman, or Home Assistant's more-info for a device that Helman doesn't know. Only a tap on a [toggle](#toggles-or-watts) switches anything.

**The short line under the name** is the row's share of the house's power now, in the colours of the rooms; it is yellow below the first limit too. The grey track stands for the whole house and is equally long in every row, so you can compare them at a glance. It is a plain share, so a charging car makes the others small, and one under 3% is only a dot. There is no line below 1 W or while the house's power is not known.

### The house mode

The header has a button with Helman's current house mode. Tap it for a menu with all modes; a tap in the menu switches the mode at once, without a confirmation. The button changes when Helman reports the new mode.

The icons and colours of the modes come from Helman; a version that doesn't provide them has only the names. There is no button with fewer than two modes, or while the current mode is not known.

### A room

![The living room in the electricity view](../assets/images/electricity-room.png){ .shot }

*The TV is selected: it hangs on a smart plug, on the living room's breaker for sockets. The plan draws its way from the backed-up box in the Utility room.*

An open room has the devices that serve its area and those whose element is placed in it, with the breakers and plugs above them. On each level they are sorted by name, with watts the one that uses the most is first.

- **Breakers**: "4 rooms" is how many rooms one serves, and **Own breaker** is one appliance alone on its breaker.
- **Under a breaker** are only its devices in this room. The others are in their rooms, and all of them under the breaker in its [box](#distribution-boxes).
- **Other things** is the [unmeasured power](#what-counts-in-a-room) of a breaker or a plug, from 1 W. It is listed only with watts, and only when it counts in this room.
- **On the plan, but not in Helman**: lights, switches, fans, climate and media players placed in the room that Helman has no device for.
- **Distribution boxes**, at the end: the boxes that are in the room, as links under a title of their own. A tap closes the room and opens the box in [its own list](#distribution-boxes). A link has no watts, because they aren't part of the room's, and the number on the room's icon doesn't count it.

A room doesn't say which box feeds a breaker. Select the breaker, and the plan draws the way from it.

With watts, breakers and devices with others under them show **this room's part**, with the whole under it: a breaker for the lights of four rooms has "≈ 12 W" and "of 61 W". The line under the name has both too, also with toggles, the part in colour and the whole in grey, or only the grey one when nothing is used here. "of …" is left out when the part is not below the whole or both read the same. Any other device shows its own reading, also when it counts in another room. A room without an area has no parts, only the whole.

**The small number on an icon** says how many rows are directly under a row, so that you see it before you tap. With watts "Other things" is one of them, so the number can change by one when Helman's unmeasured power reaches 1 W or drops below it. In a room only the rows listed there count: the breaker for lights with four lamps has 4 in its box, or 5 with watts, and 2 in the living room with two of them.

The colours mean the same for breakers and for every other device, and each says one thing:

- **The icon** says whether it is on, as in Home Assistant: orange is on or open, grey is off, closed, without power or not reachable. A device without a switch, such as a fridge, is orange also at 0 W, because nothing is switched off. The icon of a room or a box is orange when that of any breaker or device listed in it is, also while it is closed; the boxes in the room and those the box feeds don't count.
- **The watts** say whether it uses power: green from 1 W, white (dark in a light theme) for nothing. A charger that is switched off but still draws 5 W has a grey icon and green watts. The watts of rooms, of the shared power and of boxes are green from 1 W too.
- **The line that leads to a row** has the colour of its watts, also with toggles, dashed when it is off or has no power.

With watts a row shows these. With toggles only "?" and "No power" are there, in the same colours.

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

It opens from its row under the rooms and shows where the power that [counts in no single room](#what-counts-in-a-room) goes: the breakers and devices it comes from, by name or with watts the largest part first.

With watts, breakers and plugs show the shared part with the whole under it: the breaker for lights has "18 W" and "of 61 W". Devices that count in a room of their own are in that room, not here. Under a name are at most two of the rooms the device serves and the number of the others.

The plan marks nothing until you select a device, and then shows its [way](#the-way-on-the-plan) with no room muted.

### Consumers

![The breaker for lights open among the consumers](../assets/images/electricity-consumers.png){ .shot }

*The breaker for lights is open among the consumers. The plan draws its way from its box to the four rooms it serves.*

The consumers are the devices at the top of Helman's tree, mostly breakers, whatever room or box they are in. Under a name are the rooms it serves. With toggles all of them are listed by name. With watts the one that uses the most is first, the order follows the watts as they change, and the list is short:

- **Beside the plan** the list has the first five. Under the plan it has all that use at least 1 W.
- **Show 5 more consumers** lists the rest, and says how many of them are switched off.
- **Not explained by any device** is Helman's unmeasured power of the house, from 1 W. It comes after the devices that use power, beside the plan only with all consumers listed. It is no device, so it can't be selected. It is missing while Helman's value is not known.

A consumer [opens](#opening-a-row) with everything under it, always whole as in a box. With watts it stays listed while it is open, also when others use more or when it uses nothing any more.

### Distribution boxes

![A distribution box and everything it powers](../assets/images/electricity-boxes.png){ .shot }

*The backed-up box in the Utility room is selected. The violet arrow leads to the box in the garage, which it feeds.*

The last list has all distribution boxes by name. With watts the one that uses the most is first, and the order follows the watts as they change; a box without a reading is last. Its icon is orange when anything in the box is on, and grey when all is off.

Tap a box to list its breakers and other devices with their rooms, in the same order. "Fed by" names the box that feeds it, and a battery marks one that is backed up. A box on the plan is also a link at the end of its [room](#a-room).

![A breaker opened in its distribution box](../assets/images/electricity-open-breaker.png){ .shot }

*The breaker for lights is open in the box, and one of its lamps is selected.*

**Tap a breaker or a plug** in the box to list everything under it, in all rooms. One breaker in the box is open at a time, and the panel scrolls to show the opened rows.

**Other things**, listed with watts, is the [unmeasured power](#what-counts-in-a-room) of the breaker or plug. It has the room it counts in under the name, or nothing when Helman can't tell the room.

A box counts what **its own breakers and devices** use, not the boxes it feeds, so no watt is in two boxes: the 7.4 kW of the box in the garage are not in the 1.0 kW of the one that feeds it. The line under the name is the box's share of the house's power. "—" instead of its watts means that nothing in the box has a reading. Everything in a box is shown whole, never only a room's part.

**"Not reachable. It may be switched off"** means that Home Assistant reaches none of the box's breakers and nothing in it uses power. The box may have been switched off by hand, or the network may be down: from Home Assistant both look the same.

### Search

![The rooms, breakers, devices and distribution boxes found by a name](../assets/images/electricity-search.png){ .shot }

*"room" finds four rooms, two breakers and two air conditioners under a third one, and both boxes in the utility room.*

The magnifier in the header finds a room, a box, a breaker or a device by its name in the whole house, so you don't need to know its room or its breaker. While you search, the title and the watts are one small line above the field, and the house mode and the switch between toggles and watts are hidden. The results have what you chose there, toggles or watts, in the same order as the lists. The cross in the field or Esc closes the search and brings the normal lists back.

A name matches when it contains **every word** you type, in any order, whatever the case and accents: "obyv svet" finds "Světlo obývák". Only when nothing matches so, names with a small typo are found: one letter in a word of 4 to 7 letters, two in a longer one. Only names are searched, not the notes under them, the rooms of a device or entity IDs. "Other things" and devices that Helman doesn't know are never found.

The result has the three lists of the panel, each only when something in it matches, with the matching letters marked:

- **Rooms** with a matching name, also those that use nothing now, but only those [in which Helman has something](#the-rooms). A tap opens the room right in the result, with everything in it, by the same rules as in the normal list.
- **Consumers** has every matching breaker and device, under the breaker or plug it hangs on. The rows that don't match are left out, but the number on an icon still counts them. A tap selects a row and lists more: everything under a breaker or a plug. A second tap unselects it and leaves only the matches.
- **Distribution boxes** only with a matching name, not because of the devices in them. A tap opens the box right in the result, by the same rules as in the normal list.

When you change the text, an open room or box stays open while its own name matches, and a device selected in it stays selected there. Once it stops matching, a device selected in it that matches by its own name moves to the consumers. Any other selected row stays only if it still matches by its own name.

When you close the search, what is open stays open in the normal lists. A tap on a room on the plan, or on the link to a box in an open room, ends the search and opens the room or the box in the normal list.

## The way on the plan

![What the breaker for lights powers](../assets/images/electricity-breaker.png){ .shot }

*The breaker for lights is selected in the living room. It serves three more rooms, which are muted.*

A device, a breaker or a box [selected](#opening-a-row) in the panel shows its way on the plan at once. A room has none, it is only outlined.

- **Blue lines** lead from the distribution box to every room the selected thing serves, and for a box also to the rooms of the boxes below it. The arrow is at the end that gets the power.
- **Violet lines** lead from a box to a box it feeds.
- **Moving pulses** mean that at least 1 W goes that way, and they are faster with more power. When it isn't known which of the rooms uses the power, the lines to all of them move; for a box that is decided for each of its breakers on its own. With reduced motion set in the system the lines stay still.
- **The device's icon** is where its element is in the room, or in the middle of a room without one. It is orange or grey as in its row. A [door or gate](../elements/door-window.md) is found by its `control_entity` too. Devices in a [group](../elements/group.md) or an [info box](../elements/info-box.md) have no place of their own. Devices that serve several rooms have no icon. A box too close to the icon is drawn beside it.
- **Selected in a room** that it serves, the other rooms it serves are muted: a fainter fill, thinner arrows and faint pulses. When it doesn't serve that room, or is selected in a box or among the consumers, nothing is muted.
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
  show_sources: true
  return_after: 2
  limits: [50, 300, 1000]
  panel_width: 380
  panel_height: 56
```

| Option | Default | Meaning |
| --- | --- | --- |
| `position` | `bottom_right` | The corner of the plan with the switch: `top_left`, `top_right`, `bottom_left` or `bottom_right`. `hidden` removes the switch, also from the rooms, and with it the whole view. |
| `offset_x` | `"2%"` | Distance from the side. As in [element positions](positioning.md#where-an-element-sits), a number is picture pixels, so it scales with the plan, and a string with `%` is a share of the plan's width. A negative or other value is ignored. Use the offsets to keep the switch clear of something on your plan. |
| `offset_y` | `"3%"` | Distance from the top or bottom, in the same way: picture pixels, or `%` of the plan's height. |
| `show_power` | `true` | The house's watts in the switch on the plan. The header of a room keeps the room's watts. |
| `show_sources` | `true` | The pills of [the house's sources](#the-house-and-its-sources) in the panel. The house icon stays without them. Needs Helman 5.139 or newer. |
| `return_after` | `2` | Minutes after the last touch or typed letter before the normal plan returns. `0` never returns. It is off while you edit the dashboard. |
| `limits` | `[50, 300, 1000]` | The watts from which a room is yellow, orange and red. |
| `panel_width` | `380` | The width of the panel beside the plan in pixels, until someone [drags it](#the-size-of-the-panel) on the device. The limits of dragging apply. |
| `panel_height` | `56` | The same for its height under the plan, in percent of the card's height. |
