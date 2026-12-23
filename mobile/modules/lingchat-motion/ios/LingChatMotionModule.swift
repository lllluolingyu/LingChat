import ExpoModulesCore
import UIKit

public final class LingChatMotionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("LingChatMotion")

    View(SceneView.self) {
      Prop("scene") { (view: SceneView, scene: Scene) in
        view.show(scene)
      }
    }
  }
}

struct Scene: Record {
  @Field var id = ""
  @Field var effect = "none"
}

// Animate the previous and next rendered frames in the same layer transaction.
// React can release the outgoing screen and its chat lease immediately.
final class SceneView: ExpoView {
  private var current: String?

  func show(_ scene: Scene) {
    guard current != scene.id else { return }
    let previous = current
    current = scene.id
    let key = "transition"
    guard previous != nil, window != nil, scene.effect != "none" else {
      layer.removeAnimation(forKey: key)
      return
    }

    let transition = CATransition()
    transition.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 0.8, 0.2, 1)
    transition.type = .fade
    transition.duration = 0.22
    if UIAccessibility.isReduceMotionEnabled {
      transition.duration = 0.14
    } else {
      let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
      switch scene.effect {
      case "push":
        transition.type = .push
        transition.subtype = rtl ? .fromLeft : .fromRight
        transition.duration = 0.34
      case "present", "dismiss":
        transition.type = scene.effect == "present" ? .moveIn : .reveal
        transition.subtype = scene.effect == "present" ? .fromTop : .fromBottom
        transition.duration = 0.32
      default:
        break
      }
    }
    layer.add(transition, forKey: key)
  }
}
