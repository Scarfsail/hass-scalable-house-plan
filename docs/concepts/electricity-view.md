# Electricity view

The normal plan shows what is on. The electricity view shows the same plan with what **uses power now**: every room is coloured by its watts, with the house's total in the corner, and rooms whose breakers are off are marked. A panel beside the plan lists the rooms by power, or the devices of one room as a tree from the distribution box down. Select anything in it and the plan shows where it is connected.

It needs [Helman](https://github.com/Scarfsail/hass-helman) 5.134 or newer with a house power sensor, because the card takes the devices, their power sensors and their breakers from Helman. Without it there is no switch and nothing changes. Helman's devices are read when the page loads, so reload it after changing them.

![Willow Lane in the electricity view](../assets/images/electricity-view.png){ .shot }

*A car is charging in the garage, the kitchen uses more than 300 W, the terrace has its sockets switched off, and the kids' room has no power at all. The Utility room is a dashboard room, so it stays as it is. The panel shows the house.*

## The switch

One button with two halves, a plan and a bolt, switches between the normal plan and the electricity view. The half of the open view is lit, and a tap anywhere on the button changes the view. On the plan it floats in a corner with the **house's power** beside the bolt; in a room's detail it is at the right end of the header with the **room's power**. The watts are there in the normal view too, and [`show_power`](#options) hides those on the plan.

From a room's detail the switch leads to the plan with that room in the panel. From the electricity view it always returns to the normal plan, whatever is open, also from the detail of a [dashboard room](../dashboards.md) over the view.

The view returns to the normal plan by itself, 2 minutes after the last touch or typed letter by default, so a wall tablet doesn't stay in it. What is open in the panel closes with it. The time doesn't run while Helman's device detail is open, and with a room or the [shared power](#shared-between-rooms) open the view also waits until a Home Assistant dialog over it is closed.

The electricity view adds `view=electricity` to the page's address, and the normal plan removes it. So a refresh keeps the open view, and a link such as `/my-dashboard/plan?view=electricity` opens the electricity view when the page loads. The panel then starts with the house. Switching adds no step for the browser's Back.

## What the plan shows

The picture is dimmed and the usual elements are hidden. Rooms with [`show_as_dashboard`](../dashboards.md) stay as they are, with their elements and taps.

- **Colour**: yellow from 50 W, orange from 300 W, red from 1000 W by default.
- **Label**: a coloured room's watts, with the icon of the device that uses the most. When the plan itself is narrower than 600 pixels, only rooms from the second limit (orange) have a label.
- **≈** before the watts: more than half of them is Helman's estimate, not a reading.
- **Small box icon**: there is a [distribution box](#distribution-boxes) in the room.

A tap opens the room in the [panel](#the-panel), also a room with `detail_view` or `elements_clickable_on_overview`. Holding does nothing: nothing can be switched from the coloured rooms. A room with `show_as_dashboard` opens its usual detail, controls included, over the view.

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

Without an open room it shows **the house**: the rooms that use at least 1 W, the largest first, then the power shared between rooms and the distribution boxes. Tap a room in the list or on the plan, or the shared power in the list, to open it. The cross in the title, or another tap on the open room in the plan, returns to the house. Back returns to what the panel showed before: the room or the shared power opened before this one, or the house. Only a room with `show_as_dashboard` opens its usual detail also on that tap.

The title has the watts of the house, of the open room or of the shared power. The last two also have the house's power under them, "of 10.1 kW", and a line with the share of it. Both are missing while the house's power is not known, the line also below 1 W.

**The short line under the watts** is the row's share of the house's power now, in the colours of the rooms; it is yellow below the first limit too. The grey track stands for the whole house and is equally long in every row, so you can compare them at a glance. It is a plain share, so a charging car makes the others small, and one under 3% is only a dot. There is no line below 1 W or while the house's power is not known.

![The electricity view on a phone](../assets/images/electricity-phone.png){ .shot width="320" }

### The house mode

The title of the house has a button with Helman's current house mode. Tap it for a menu with all modes; a tap in the menu switches the mode at once, without a confirmation. The button changes when Helman reports the new mode. It is the only thing in the panel that switches anything.

The icons and colours of the modes come from Helman; a version that doesn't provide them has only the names. There is no button in an open room, with fewer than two modes, or while the current mode is not known.

### A room

![The living room in the electricity view](../assets/images/electricity-room.png){ .shot }

*The TV is selected: it hangs on a smart plug, on the living room's breaker for sockets, in the backed-up box in the Utility room.*

A room is one tree: distribution box, breaker, smart plug, device. It has the devices that serve the room's area and those whose element is placed in the room, with everything above them. The open room has a white outline on the plan.

- **Distribution box**: a frame around its breakers and other devices. A battery marks one that is backed up.
- **Breakers** for lights come first, then those for sockets, then the rest. **Own breaker** is one appliance alone on its breaker.
- **Under a breaker** are its devices in this room, the largest first. **Other things** is what the breaker reads beyond its devices. When that doesn't count in this room, because Helman can't tell the room or counts it in another one, the row is grey and says so. The last line unfolds the breaker's devices in other rooms.
- **On the plan, but not in Helman**: lights, switches, fans, climate and media players placed in the room that Helman has no device for.

Boxes, breakers and devices with others under them show **this room's part**, with the whole under it: a breaker for the lights of four rooms has "≈ 12 W" and "of 61 W". The line under the watts has both too, the part in colour and the whole in grey, or only the grey one when nothing is used here. "of …" is left out when the part is not below the whole or both read the same. Any other device shows its own reading, also when it counts in another room. A room without an area has no parts, only the whole.

**The small number on an icon** says how many rows are directly under a row, so that you see it before you tap: under a room, a box, a breaker or a plug, in the house and in a room. "Other things" is one of them, also when it is grey, so the number can change by one when that reaches 1 W or drops below it. The line with the devices in other rooms doesn't count. The breaker for lights with four lamps has 5 in the house, and 3 in the living room with two of them. The numbers of the rooms are counted once: after a change in Helman or in Home Assistant's areas they may need a page reload.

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

It opens from its row in the house and shows where the power that [counts in no single room](#what-counts-in-a-room) goes, as the same tree with everything above it.

Boxes, breakers and plugs show the shared part with the whole under it: the breaker for lights has "18 W" and "of 61 W". **Other things** has an orange icon and green watts here when it counts as shared, and is grey when it counts in a room. Devices that count in a room of their own are folded in the last line, "4 more in 3 other rooms". Under a name are at most two of the rooms the device serves and the number of the others.

The plan marks nothing until you select a row, and then shows its [way](#the-way-on-the-plan) with no room muted.

### Distribution boxes

![A distribution box and everything it powers](../assets/images/electricity-boxes.png){ .shot }

*The backed-up box in the Utility room is selected. The violet arrow leads to the box in the garage, which it feeds.*

The house lists all distribution boxes, and a room those that are in it. Select one to list its breakers and other devices with their rooms. "Fed by" names the box above it.

![A breaker opened in its distribution box](../assets/images/electricity-open-breaker.png){ .shot }

*The breaker for lights is open in the box, and one of its lamps is selected.*

**Tap a breaker or a plug** in the box to open it: everything under it is listed, also what hangs on a plug, and can be selected like in a room. One box and one breaker in it are open at a time, and the panel scrolls to show the opened rows. **A second tap** on the selected row goes one level up: from a device to its plug or breaker, from a breaker to the box, and from the box to the closed list.

**Other things** always has an orange icon and green watts here, because its watts are a part of the box. The room it counts in is under the name, or nothing when Helman can't tell the room.

A box counts what **its own breakers and devices** use, not the boxes it feeds, so no watt is in two boxes: the 7.4 kW of the box in the garage are not in the 1.0 kW of the one that feeds it. The line under the watts is the box's share of the house's power. "—" means that nothing in the box has a reading. These lists always show the whole box; only the frames in the tree of a room or of the shared power show a part of it.

**"Not reachable. It may be switched off"** means that Home Assistant reaches none of the box's breakers and nothing in it uses power. The box may have been switched off by hand, or the network may be down: from Home Assistant both look the same.

### Search

![The matches in the living room and in the rest of the house](../assets/images/electricity-search.png){ .shot }

*"light" with the living room open: its own ceiling light first, then the hallway light in the rest of the house.*

The magnifier after the title finds a box, a breaker, a device or a room by its name, so you don't need to know its room or its breaker. It is in the house, in an open room and in the shared power. While you search, the title and the watts are one small line above the field, and the house mode and the cross of the room are hidden. The cross in the field or Esc closes the search and brings the normal list back.

A name matches when it contains **every word** you type, in any order, whatever the case and accents: "obyv svet" finds "Světlo obývák". Only when nothing matches so, names with a small typo are found: one letter in a word of 4 to 7 letters, two in a longer one. Only names are searched, not the notes under them, the rooms of a device or entity IDs, and "Other things" is never found.

The result has up to three parts:

- **The open room** or the shared power, with its part of the watts, also with devices that Helman doesn't know. In the house this part is missing.
- **Rooms** with a matching name, also those that use nothing now. A tap opens the room in the panel, also one with `show_as_dashboard`.
- **The rest of the house**, in the house called Distribution boxes: whole boxes with the devices of all rooms. What is found in the open room isn't found here again.

Every match is under its box and breaker, and the matching letters are marked. The rows under a breaker that don't match are left out, but the number on its icon still counts them. **Tap a row** to select it, show its [way on the plan](#the-way-on-the-plan) and list more: the rows directly in a box, or everything under a breaker or a plug. A second tap unselects it and leaves only the matches, also in the boxes.

When you change the text, the selected row stays selected only if it still matches by its own name. When you close the search, it stays if the normal list has it, and in the house its box is open at it. Opening another room or returning to the house ends the search.

## The way on the plan

![What the breaker for lights powers](../assets/images/electricity-breaker.png){ .shot }

*The breaker for lights is selected in the living room. It serves three more rooms, which are muted.*

A tap on a device, a breaker or a box in the panel **selects** it and shows its way on the plan at once. A second tap unselects it, only in the lists of [distribution boxes](#distribution-boxes) it goes one level up, except in the result of a [search](#search). A tap on the round icon of a device or a breaker selects it and opens its detail in Helman, or Home Assistant's more-info for a device that Helman doesn't know. A box has no detail. None of these taps switches anything. Folding the list with the selected row unselects it.

The selection **stays when you open another room** or the shared power, return to the house or go Back, as long as the panel lists the selected device or box there, so you can compare one breaker between its rooms. Otherwise it is cleared. The lists of boxes open for the selected device. The folded devices of other rooms don't count as listed.

- **Blue lines** lead from the distribution box to every room the selected thing serves, and for a box also to the rooms of the boxes below it. The arrow is at the end that gets the power.
- **Violet lines** lead from a box to a box it feeds.
- **Moving pulses** mean that at least 1 W goes that way, and they are faster with more power. When it isn't known which of the rooms uses the power, the lines to all of them move; for a box that is decided for each of its breakers on its own. With reduced motion set in the system the lines stay still.
- **The device's icon** is where its element is in the room, or in the middle of a room without one. It is orange or grey as in its row. A [door or gate](../elements/door-window.md) is found by its `control_entity` too. Devices in a [group](../elements/group.md) or an [info box](../elements/info-box.md) have no place of their own. Devices that serve several rooms have no icon. A box too close to the icon is drawn beside it.
- **With a room open** that the selected thing serves, the other rooms it serves are muted: a fainter fill, thinner arrows and faint pulses. When it doesn't serve the open room, nothing is muted.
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
