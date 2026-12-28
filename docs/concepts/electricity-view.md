# Electricity view

The normal plan shows what is on. The electricity view shows the same plan with what **uses power now**: every room is coloured by its watts, with the house's total in the corner, and rooms whose breakers are off are marked. A room shows its devices as a tree, from the distribution box down to the device.

It needs [Helman](https://github.com/Scarfsail/hass-helman) 5.134 or newer with a house power sensor, because the card takes the devices, their power sensors and their breakers from Helman. Without it there is no switch and nothing changes. Helman's devices are read when the page loads, so reload it after changing them.

![Willow Lane in the electricity view](../assets/images/electricity-view.png){ .shot }

*A car is charging in the garage, the kitchen uses more than 300 W, the terrace has its sockets switched off, and the kids' room has no power at all. The Utility room is a dashboard room, so it stays as it is.*

## The switch

Two buttons, a plan and a bolt, switch between the normal plan and the electricity view. On the overview they float in a corner with the **house's power** beside the bolt; in a room they are at the right end of the header with the **room's power**. The watts are there in the normal view too.

The chosen view carries over when you open or close a room.

The view returns to the normal plan by itself, 2 minutes after the last touch by default, so a wall tablet doesn't stay in it. An open room closes with it. The time doesn't run while Helman's device detail is open.

## What the plan shows

The picture is dimmed and the usual elements are hidden. Rooms with [`show_as_dashboard`](../dashboards.md) stay as they are, with their elements and taps.

- **Colour**: yellow from 50 W, orange from 300 W, red from 1000 W by default.
- **Label**: a coloured room's watts, with the icon of the device that uses the most. On a card narrower than 600 pixels only rooms from the second limit (orange) have a label.
- **≈** before the watts: more than half of them is Helman's estimate, not a reading.
- **Small box icon**: there is a [distribution box](#rooms-with-a-distribution-box) in the room.

A tap opens the room in the card, also in a room with `detail_view` or `elements_clickable_on_overview`. Holding does nothing: nothing can be switched from the coloured rooms.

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

**Shared between rooms**, beside the switch, is what devices that serve two or more areas use without counting in one of them, for example the unmeasured rest of a breaker for the lights of several rooms. Tap it to list the devices with their areas.

The rooms and the shared power need not add up to the house. Devices without an area, or in an area that is not on the plan, are in neither, and the house's meter also reads what Helman has no device for.

## A room

![The living room in the electricity view](../assets/images/electricity-room.png){ .shot }

*The floor lamp is selected: it hangs on the breaker for lights in the backed-up box in the Utility room.*

Beside the room is one tree: distribution box, breaker, smart plug, device. It has the devices that serve the room's area and those whose element is placed in the room, with everything above them. Above it are the room's power and how many of its devices use power, are off or idle, have no power or can't be reached.

- **Distribution box**: a battery marks one that is backed up. Tap it to open the room where the box is, if that room is on the plan.
- **Breakers** for lights come first, then those for sockets, then the rest. **Own breaker** is one appliance alone on its breaker.
- **Under a breaker** are its devices in this room, the largest first. **Other things** is what the breaker reads beyond its devices. When Helman can't tell which room that belongs to, the row says so and the room's power doesn't include it. The last line unfolds the breaker's devices in other rooms.
- **On the plan, but not in Helman**: lights, switches, fans, climate and media players placed in the room that Helman has no device for.

| Row | Meaning |
| --- | --- |
| **27 W**, yellow icon | Uses power, from 1 W. With "≈" it is Helman's estimate. |
| **0 W** or **—**, grey | Uses nothing, or there is no reading. |
| **Off**, grey | Switched off. |
| **Off**, orange | A breaker, or a plug with devices under it, that cuts their power. |
| **No power**, orange | Something above it is off. |
| **?**, grey | Home Assistant can't reach it. |
| **On**, green | A breaker for a room or for several devices, with its total and number of rooms under the name. |

"Off in Night mode" under the name means that Helman's current house mode switches the device off.

The room's elements that belong to a Helman device show its icon, name and state in their usual places. A [door or gate](../elements/door-window.md) is found by its `control_entity` too. Devices in a [group](../elements/group.md) or an [info box](../elements/info-box.md) are in the tree only. The other elements are hidden.

A tap on a row or an icon **selects** the device and marks the way to it; a breaker marks the icons of everything on it. Nothing is switched. The buttons under the row open the device's **Details** in Helman and, for a breaker, [show it on the plan](#show-on-the-plan).

A room with `show_as_dashboard` opened from the plan shows its usual detail, controls included. Opened through a distribution box it shows the tree.

On a card narrower than 800 pixels the tree and the picture are in two tabs, **List** and **Room**. *Room* shows only the way to the selected device under the picture.

### Rooms with a distribution box

![The Utility room with two distribution boxes](../assets/images/electricity-boxes.png){ .shot }

Under the tree, every box in the room unfolds to what feeds it, the boxes it feeds and its devices with their rooms. A box shows the power of its own devices, without the boxes it feeds.

**"Not reachable. It may be switched off"** means that Home Assistant reaches none of the box's breakers and nothing in it uses power. The box may have been switched off by hand, or the network may be down: from Home Assistant both look the same.

### Show on the plan

![What the breaker for air conditioning powers](../assets/images/electricity-on-plan.png){ .shot }

The plan marks every room that the breaker powers, with a dashed line from its box, and solid lines between the boxes on the way to it. For a box it marks the rooms of all its devices and of the boxes below it. A box that is not on the plan is left out of the lines. Tap the label at the edge to close it.

## Options

Set them in the **Electricity view** section of the [visual editor](../getting-started/visual-editor.md), or in YAML:

```yaml
type: custom:scalable-house-plan
electricity_view:
  position: bottom_right
  offset_x: 2
  offset_y: 3
  return_after: 2
  limits: [50, 300, 1000]
```

| Option | Default | Meaning |
| --- | --- | --- |
| `position` | `bottom_right` | The corner of the switch on the overview: `top_left`, `top_right`, `bottom_left` or `bottom_right`. `hidden` removes the switch, also from the rooms, and with it the whole view. |
| `offset_x` | `2` | Distance from the side, in % of the card's width (0 to 40). Use the offsets to keep the switch clear of something on your plan. |
| `offset_y` | `3` | Distance from the top or bottom, in % of the card's height (0 to 40). |
| `return_after` | `2` | Minutes after the last touch before the normal plan returns. `0` never returns. It is off while you edit the dashboard. |
| `limits` | `[50, 300, 1000]` | The watts from which a room is yellow, orange and red. |
